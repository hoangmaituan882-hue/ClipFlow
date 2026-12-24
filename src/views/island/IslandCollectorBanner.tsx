import './styles/panel-collector.css';

import { ClipboardCheck, Square, Undo2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { notes } from '@/lib/ipc/workspace';
import type { NoteCollectorState } from '@/lib/types';

export function IslandCollectorBanner({
  onOpenNote,
}: {
  onOpenNote: (noteId: string) => void;
}) {
  const { t } = useTranslation();
  const [collector, setCollector] = useState<NoteCollectorState | null>(null);

  useEffect(() => {
    void notes.collectorStatus().then(setCollector).catch(() => undefined);
  }, []);

  useEvent('notes-collector-changed', (next) => {
    setCollector(next);
  });

  if (!collector?.active) return null;

  return (
    <div
      className="isl-collector-bar"
      role="status"
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className="isl-collector-bar__target"
        onClick={() => onOpenNote(collector.noteId)}
      >
        <ClipboardCheck size={12} strokeWidth={2.2} />
        <span>
          {t('notes.collector.islandStatus', {
            title: collector.noteTitle.trim() || t('notes.untitled'),
            count: collector.count,
          })}
        </span>
      </button>
      <div className="isl-collector-bar__actions">
        {collector.canUndo && (
          <button
            type="button"
            className="isl-collector-bar__btn"
            title={t('notes.cardMode.undo')}
            onClick={() => void notes.collectorUndo().catch(() => undefined)}
          >
            <Undo2 size={11} strokeWidth={2.2} />
            <span>{t('notes.cardMode.undo')}</span>
          </button>
        )}
        <button
          type="button"
          className="isl-collector-bar__btn is-stop"
          title={t('notes.collector.stop')}
          onClick={() => void notes.collectorStop().catch(() => undefined)}
        >
          <Square size={9} fill="currentColor" />
          <span>{t('notes.collector.stopShort')}</span>
        </button>
      </div>
    </div>
  );
}
