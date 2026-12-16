import { getCurrentWindow } from '@tauri-apps/api/window';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useEvent } from '@/lib/events';
import { notes } from '@/lib/ipc';
import { windowLabel } from '@/lib/platform';
import type { NoteDesktopStack, NoteItem } from '@/lib/types';

import { paletteOf } from '../notes/noteTheme';

const STACK_PREFIX = 'notes-editor-stack-';

export function stackIdFromWindowLabel(): string | null {
  const lbl = windowLabel();
  return lbl.startsWith(STACK_PREFIX) ? lbl.slice(STACK_PREFIX.length) : null;
}

export interface UseNoteStackOptions {
  openNotes: NoteItem[];
  flushSave: () => Promise<boolean>;
  onSelectNote: (noteId: string | null, dir?: 1 | -1) => void;
}

export function useNoteStack({
  openNotes,
  flushSave,
  onSelectNote,
}: UseNoteStackOptions) {
  const stackId = useMemo(() => stackIdFromWindowLabel(), []);
  const isStack = stackId !== null;
  const [stack, setStack] = useState<NoteDesktopStack | null>(null);
  const rememberTimerRef = useRef<number | null>(null);
  const activeIdRef = useRef<string | null>(null);

  const loadStack = useCallback(() => {
    if (!stackId) return;
    void notes
      .stackGet(stackId)
      .then((loaded) => {
        setStack(loaded);
        const nextId = loaded?.noteIds[loaded.activeIndex] ?? null;
        if (nextId !== activeIdRef.current) {
          activeIdRef.current = nextId;
          onSelectNote(nextId);
        }
      })
      .catch(() => undefined);
  }, [onSelectNote, stackId]);

  useEffect(() => {
    if (isStack) loadStack();
  }, [isStack, loadStack]);

  useEvent('notes-stack-changed', (changedId) => {
    if (stackId && changedId === stackId) loadStack();
  });

  useEvent('notes-changed', () => {
    if (isStack) loadStack();
  });

  // 卡组窗口独立持久化坐标与尺寸
  useEffect(() => {
    if (!stackId) return;
    let alive = true;
    const win = getCurrentWindow();
    const unlisteners: Array<() => void> = [];
    const scheduleRemember = () => {
      if (!alive) return;
      if (rememberTimerRef.current !== null) window.clearTimeout(rememberTimerRef.current);
      rememberTimerRef.current = window.setTimeout(() => {
        rememberTimerRef.current = null;
        if (!alive) return;
        void notes.stackUpdate({ id: stackId, rememberWindow: true }).catch(() => undefined);
      }, 240);
    };
    void Promise.all([win.onMoved(scheduleRemember), win.onResized(scheduleRemember)])
      .then(([u1, u2]) => {
        if (!alive) {
          u1();
          u2();
        } else {
          unlisteners.push(u1, u2);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      if (rememberTimerRef.current !== null) {
        window.clearTimeout(rememberTimerRef.current);
        rememberTimerRef.current = null;
      }
      for (const fn of unlisteners) fn();
    };
  }, [stackId]);

  const stepCard = useCallback(
    async (dir: 1 | -1) => {
      if (!stack || stack.noteIds.length <= 1) return;
      if (!(await flushSave())) return;
      const len = stack.noteIds.length;
      const nextIndex = (stack.activeIndex + dir + len) % len;
      const nextId = stack.noteIds[nextIndex] ?? null;
      setStack((prev) => (prev ? { ...prev, activeIndex: nextIndex } : prev));
      activeIdRef.current = nextId;
      onSelectNote(nextId, dir);
      void notes.stackUpdate({ id: stack.id, activeIndex: nextIndex }).catch(() => undefined);
    },
    [flushSave, onSelectNote, stack],
  );

  const toggleStackAlwaysOnTop = useCallback(async () => {
    if (!stack) return;
    const next = !stack.alwaysOnTop;
    setStack((prev) => (prev ? { ...prev, alwaysOnTop: next } : prev));
    try {
      const updated = await notes.stackUpdate({ id: stack.id, alwaysOnTop: next });
      setStack(updated);
    } catch {
      // ignore
    }
  }, [stack]);

  const addNewNoteToStack = useCallback(async () => {
    if (!stack) return;
    const created = await notes.create({
      folderId: stack.sourceFolderId ?? undefined,
      insertTop: true,
    });
    if (stack.sourceFolderId) {
      loadStack();
      return;
    }
    const nextIds = [created.id, ...stack.noteIds];
    const updated = await notes.stackUpdate({
      id: stack.id,
      noteIds: nextIds,
      activeIndex: 0,
    });
    setStack(updated);
    activeIdRef.current = created.id;
    onSelectNote(created.id, -1);
  }, [loadStack, onSelectNote, stack]);

  const closeStack = useCallback(async () => {
    if (!stackId) return;
    await flushSave();
    await notes.stackDelete(stackId);
  }, [flushSave, stackId]);

  const backingColors = useMemo(() => {
    if (!stack || stack.noteIds.length <= 1) return [];
    const byId = new Map(openNotes.map((n) => [n.id, n]));
    const out: string[] = [];
    for (let step = 1; step <= Math.min(2, stack.noteIds.length - 1); step += 1) {
      const id = stack.noteIds[(stack.activeIndex + step) % stack.noteIds.length]!;
      const n = byId.get(id);
      out.push(paletteOf(n?.color).bg);
    }
    return out;
  }, [openNotes, stack]);

  return {
    isStack,
    stackId,
    stack,
    backingColors,
    stepCard,
    toggleStackAlwaysOnTop,
    addNewNoteToStack,
    closeStack,
    reloadStack: loadStack,
  };
}
