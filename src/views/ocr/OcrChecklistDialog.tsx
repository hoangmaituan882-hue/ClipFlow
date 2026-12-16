import { Check, ListTodo, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { notes } from '@/lib/ipc';
import type { NoteItem } from '@/lib/types';
import { Button } from '@/ui/controls';
import { notify } from '@/ui/overlays';
import {
  formatOcrChecklistMarkdown,
  parseOcrLinesToTodos,
} from '@/views/notes/noteOcrChecklist';
import { appendNoteTodo } from '@/views/notes/noteTodoActions';

interface ChecklistRow {
  text: string;
  checked: boolean;
  selected: boolean;
}

export function OcrChecklistDialog({
  open,
  rawText,
  onClose,
}: {
  open: boolean;
  rawText: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState('');
  const [rows, setRows] = useState<ChecklistRow[]>([]);
  const [targetId, setTargetId] = useState<string>('__new__');
  const [activeNotes, setActiveNotes] = useState<NoteItem[]>([]);
  const [openAfter, setOpenAfter] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    const parsed = parseOcrLinesToTodos(rawText);
    setRows(parsed.map((it) => ({ ...it, selected: true })));
    const first = parsed[0]?.text ?? '';
    setTitle(first.length > 26 ? `${first.slice(0, 26)}…` : first);
    setTargetId('__new__');
    void notes
      .list({ status: 'active' })
      .then((list) => setActiveNotes(list.slice(0, 24)))
      .catch(() => setActiveNotes([]));
  }, [open, rawText]);

  if (!open) return null;

  const selectedCount = rows.filter((r) => r.selected && r.text.trim().length > 0).length;

  const handleConfirm = async () => {
    const md = formatOcrChecklistMarkdown(rows);
    if (!md) return;
    setSaving(true);
    try {
      if (targetId === '__new__') {
        await notes.quickCreate({
          title: title.trim() || t('notes.ocrChecklist.defaultTitle'),
          body: md,
          openWindow: openAfter,
        });
      } else {
        const target = activeNotes.find((n) => n.id === targetId);
        if (target) {
          await appendNoteTodo(target, md);
          if (openAfter) {
            await notes.openEditor(target.id);
          }
        }
      }
      notify.success(t('notes.ocrChecklist.created'));
      onClose();
    } catch (err) {
      notify.error(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="ocr-checklist-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('notes.ocrChecklist.title')}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="ocr-checklist-modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="ocr-checklist-head">
          <span className="ocr-checklist-title">
            <ListTodo size={15} strokeWidth={2} />
            {t('notes.ocrChecklist.title')}
          </span>
          <button
            type="button"
            className="ocr-checklist-close"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>

        <div className="ocr-checklist-field">
          <label className="ocr-checklist-label">{t('notes.ocrChecklist.target')}</label>
          <select
            className="ocr-checklist-select"
            value={targetId}
            onChange={(e) => setTargetId(e.target.value)}
          >
            <option value="__new__">{t('notes.ocrChecklist.newNote')}</option>
            {activeNotes.map((n) => (
              <option key={n.id} value={n.id}>
                {t('notes.ocrChecklist.appendTo', {
                  title: n.title.trim() || t('notes.untitled'),
                })}
              </option>
            ))}
          </select>
        </div>

        {targetId === '__new__' && (
          <div className="ocr-checklist-field">
            <label className="ocr-checklist-label">{t('notes.ocrChecklist.noteTitle')}</label>
            <input
              type="text"
              className="ocr-checklist-input"
              value={title}
              placeholder={t('notes.ocrChecklist.defaultTitle')}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
        )}

        <div className="ocr-checklist-list">
          {rows.length === 0 ? (
            <p className="ocr-checklist-empty">{t('notes.ocrChecklist.empty')}</p>
          ) : (
            rows.map((row, idx) => (
              <div key={idx} className="ocr-checklist-row">
                <button
                  type="button"
                  className={`ocr-checklist-cb${row.selected ? ' is-on' : ''}`}
                  aria-label={`toggle-${idx}`}
                  onClick={() =>
                    setRows((prev) =>
                      prev.map((it, i) => (i === idx ? { ...it, selected: !it.selected } : it)),
                    )
                  }
                >
                  {row.selected && <Check size={10} strokeWidth={3} />}
                </button>
                <input
                  type="text"
                  className="ocr-checklist-row-input"
                  value={row.text}
                  onChange={(e) =>
                    setRows((prev) =>
                      prev.map((it, i) => (i === idx ? { ...it, text: e.target.value } : it)),
                    )
                  }
                />
              </div>
            ))
          )}
        </div>

        <div className="ocr-checklist-foot">
          <label className="ocr-checklist-check">
            <input
              type="checkbox"
              checked={openAfter}
              onChange={(e) => setOpenAfter(e.target.checked)}
            />
            <span>{t('notes.ocrChecklist.openAfter')}</span>
          </label>
          <div className="ocr-checklist-btns">
            <Button onClick={onClose}>{t('common.cancel')}</Button>
            <Button
              variant="primary"
              disabled={saving || selectedCount === 0}
              onClick={() => void handleConfirm()}
            >
              {t('notes.ocrChecklist.confirm', { count: selectedCount })}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
