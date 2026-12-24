import i18n from '@/i18n';
import { AppError } from '@/lib/ipc/transport';
import { notes } from '@/lib/ipc/workspace';
import type { NoteItem } from '@/lib/types';
import { notify } from '@/ui/host';

import { parseInlineTodoSegments } from './noteMarkdown';
import { extractNoteTriggerSpecs } from './noteTriggers';

export function isNoteConflict(error: unknown) {
  return error instanceof AppError && error.code === 'note_conflict';
}

// Keep a single writer per note in this webview. Other windows use SQLite revisions.
const queues = new Map<string, Promise<unknown>>();

export function queueNoteWrite<T>(id: string, operation: () => Promise<T>): Promise<T> {
  const pending = queues.get(id) ?? Promise.resolve();
  const next = pending.then(operation, operation);
  queues.set(id, next);
  const finish = () => {
    if (queues.get(id) === next) queues.delete(id);
  };
  void next.then(finish, finish);
  return next;
}

// A committed body must not be rolled back if the scheduler alone needs retrying.
export async function syncSavedTriggers(note: NoteItem, previous: string) {
  if (!note.body.includes('@') && !previous.includes('@')) return;
  let latest = note;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (attempt) latest = await notes.get(note.id);
      const apps = latest.body.includes('@') ? await notes.knownApps(false) : [];
      const specs = extractNoteTriggerSpecs(latest.body, apps);
      await notes.syncTriggers(note.id, specs, latest.revision);
      return;
    } catch (error) {
      if (error instanceof AppError && error.code === 'not_found') return;
      if (attempt === 2) notify.error(i18n.t('notes.triggerSyncFailed'));
    }
  }
}

function reportWriteError(error: unknown): never {
  notify.error(isNoteConflict(error) ? i18n.t('notes.taskChanged') : error);
  throw error;
}

export function setNoteTodo(note: NoteItem, originalLineIndex: number, inlineIndex?: number, target?: boolean) {
  const line = note.body.split(/\r?\n/)[originalLineIndex] ?? '';
  const inline = parseInlineTodoSegments(line).find(
    (part) => part.kind === 'todo' && part.inlineIndex === inlineIndex,
  );
  const checked = target ?? (inline?.kind === 'todo' ? !inline.done : /^\s*[-*+]\s+\[ \]/.test(line));
  return queueNoteWrite(note.id, async () => {
    const saved = await notes.setTodo({
      noteId: note.id, originalLineIndex, inlineIndex, checked,
      expectedLineText: line, expectedRevision: note.revision,
    });
    await syncSavedTriggers(saved, note.body);
    return saved;
  }).catch(reportWriteError);
}

export function appendNoteTodo(note: NoteItem, line: string) {
  return queueNoteWrite(note.id, async () => {
    for (let attempt = 0; ; attempt++) {
      const latest = await notes.get(note.id);
      const sep = latest.body && !latest.body.endsWith('\n') ? '\n' : '';
      try {
        const saved = await notes.update({
          id: note.id, body: latest.body + sep + line, expectedRevision: latest.revision,
        });
        await syncSavedTriggers(saved, latest.body);
        return saved;
      } catch (error) {
        if (attempt >= 2 || !isNoteConflict(error)) throw error;
      }
    }
  }).catch(reportWriteError);
}
