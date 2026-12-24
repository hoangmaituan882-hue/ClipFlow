import { useCallback, useEffect, useRef } from 'react';

import i18n from '@/i18n';
import { AppError } from '@/lib/ipc/transport';
import { notes } from '@/lib/ipc/workspace';
import type { NoteItem } from '@/lib/types';
import { notify } from '@/ui/host';

import { mergeNoteText, type NoteText } from './noteMerge';
import { isNoteConflict, queueNoteWrite, syncSavedTriggers } from './noteTodoActions';

type Session = {
  base: NoteItem;
  draft: NoteText;
  dirty: boolean;
  timer?: number;
  saving?: Promise<boolean>;
  incoming?: NoteItem;
  key: string;
};

// A tab can be reopened while its previous save is still in flight.
const savingSessions = new Map<string, Session>();

function persist(session: Session) {
  try {
    if (!session.dirty) {
      localStorage.removeItem(session.key);
      return;
    }
    const { title, body, revision } = session.base;
    localStorage.setItem(session.key, JSON.stringify({ title, body, revision, draft: session.draft }));
  } catch (error) {
    notify.error(error);
  }
}

async function commit(base: NoteItem, draft: NoteText) {
  let latest = base;
  for (let attempt = 0; attempt < 3; attempt++) {
    const merged = mergeNoteText(base, draft, latest);
    if (!merged) break;
    if (merged.title === latest.title && merged.body === latest.body) return latest;
    try {
      const saved = await notes.update({
        id: latest.id, expectedRevision: latest.revision,
        title: merged.title === latest.title ? undefined : merged.title,
        body: merged.body === latest.body ? undefined : merged.body,
      });
      if (saved.body !== latest.body) void syncSavedTriggers(saved, latest.body);
      return saved;
    } catch (error) {
      if (!isNoteConflict(error)) throw error;
      latest = await notes.get(base.id);
    }
  }
  return null;
}

async function saveCopy(base: NoteItem, draft: NoteText) {
  await notes.create({
    title: `${i18n.t('notes.draftTitle')} · ${draft.title || base.title}`,
    body: draft.body, color: base.color, font: base.font, appearance: base.appearance ?? { version: 1 },
  });
  notify.info(i18n.t('notes.draftRecovered'));
}

export function useNoteDraft(
  note: NoteItem | null,
  owner: string,
  apply: (saved: NoteItem, text: NoteText) => void,
) {
  const current = useRef<Session | null>(null);
  const onApply = useRef(apply);
  onApply.current = apply;

  const flush = useCallback((session = current.current): Promise<boolean> => {
    if (!session) return Promise.resolve(true);
    window.clearTimeout(session.timer);
    if (session.saving) return session.saving;
    if (!session.dirty) return Promise.resolve(true);
    const pending = queueNoteWrite(session.base.id, async () => {
      while (session.dirty) {
        const { base, draft } = session;
        let saved: NoteItem | null;
        try {
          saved = await commit(base, draft);
        } catch (error) {
          if (!(error instanceof AppError && error.code === 'not_found')) throw error;
          saved = null;
        }
        if (!saved) {
          const copy = session.draft;
          await saveCopy(base, copy);
          if (session.draft !== copy) continue;
          session.dirty = false;
          persist(session);
          if (current.current === session) {
            const latest = await notes.get(base.id).catch(() => null);
            if (latest && current.current === session && !session.dirty) {
              session.base = latest;
              session.draft = latest;
              onApply.current(latest, latest);
            }
          }
          continue;
        }
        // A keystroke during IPC belongs to the next revision.
        if (session.incoming && session.incoming.revision > saved.revision) {
          saved = session.incoming;
        }
        session.incoming = undefined;
        const next = mergeNoteText(draft, session.draft, saved);
        if (!next) {
          const copy = session.draft;
          await saveCopy(base, copy);
          if (session.draft !== copy) continue;
        }
        session.base = saved;
        session.draft = next ?? saved;
        session.dirty = session.draft.title !== saved.title || session.draft.body !== saved.body;
        persist(session);
        if (current.current === session) onApply.current(saved, session.draft);
      }
      return true;
    }).catch((error) => {
      persist(session);
      notify.error(error);
      return false;
    }).finally(() => {
      session.saving = undefined;
      savingSessions.delete(session.key);
    });
    session.saving = pending;
    savingSessions.set(session.key, session);
    return pending;
  }, []);

  useEffect(() => {
    const previous = current.current;
    if (previous && previous.base.id === note?.id) {
      if (note.revision <= previous.base.revision) return;
      if (previous.dirty) {
        if (!previous.incoming || previous.incoming.revision < note.revision) {
          previous.incoming = note;
        }
      } else {
        previous.base = note;
        previous.draft = note;
        onApply.current(note, note);
      }
      return;
    }
    if (previous) void flush(previous);
    current.current = null;
    if (!note) return;
    const key = `clipflow:note-draft:${owner}:${note.id}`;
    const pending = savingSessions.get(key);
    if (pending) {
      current.current = pending;
      onApply.current(note, pending.draft);
      return;
    }
    const session: Session = { base: note, draft: note, dirty: false, key };
    current.current = session;
    try {
      const raw = localStorage.getItem(key);
      if (raw) {
        const data = JSON.parse(raw);
        if (Number.isSafeInteger(data.revision) && typeof data.body === 'string' &&
          typeof data.title === 'string' && typeof data.draft?.body === 'string' &&
          typeof data.draft.title === 'string') {
          session.base = { ...note, revision: data.revision, title: data.title, body: data.body };
          session.draft = data.draft;
          session.dirty = true;
          void flush(session);
        }
      }
    } catch (error) {
      notify.error(error);
    }
    onApply.current(note, session.draft);
  }, [note, owner, flush]);

  useEffect(() => {
    const save = () => { void flush(); };
    window.addEventListener('beforeunload', save);
    return () => {
      window.removeEventListener('beforeunload', save);
      save();
      current.current = null;
    };
  }, [flush]);

  const schedule = useCallback((id: string, title: string, body: string) => {
    const session = current.current;
    if (!session || session.base.id !== id) return;
    session.draft = { title, body };
    session.dirty = true;
    persist(session);
    window.clearTimeout(session.timer);
    session.timer = window.setTimeout(() => void flush(session), 250);
  }, [flush]);

  return { schedule, flush, current };
}
