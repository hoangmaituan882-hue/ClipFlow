import { getCurrentWindow } from '@tauri-apps/api/window';
import type { CSSProperties } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { notes } from '@/lib/ipc';
import { useSettingsStore } from '@/lib/settings';
import type { NoteAppearance, NoteColor, NoteItem, NoteStickerConfig } from '@/lib/types';

import type { NoteStyleDraft } from '../notes/NoteAppearancePopover';
import { paperOf, paperStyle } from '../notes/notePaper';
import { playTodoCheckTick } from '../notes/noteSound';
import { withSticker } from '../notes/noteStickers';
import { isNoteConflict, queueNoteWrite, setNoteTodo, syncSavedTriggers } from '../notes/noteTodoActions';
import {
  clearDoneTodos,
  completeAllTodos,
  resetAllTodos,
  type CardContentMode,
  type CardDoneOrder,
} from '../notes/noteTodoBatch';
import type { CardSizePreset } from './NoteCardModeView';

export interface UseNoteDesktopCardOptions {
  activeNoteId: string;
  isStack?: boolean;
  note: NoteItem | null;
  color: NoteColor;
  noteFont: string;
  bodySize: number;
  flushSave: () => Promise<boolean>;
  onNoteUpdated: (saved: NoteItem) => void;
  onAfterEnterEdit: () => void;
}

export interface PeelVeilState {
  seq: number;
  style: CSSProperties;
}

export function useNoteDesktopCard({
  activeNoteId,
  isStack = false,
  note,
  color,
  noteFont,
  bodySize,
  flushSave,
  onNoteUpdated,
  onAfterEnterEdit,
}: UseNoteDesktopCardOptions) {
  const [resident, setResident] = useState(isStack);
  const [cardMode, setCardMode] = useState(isStack);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [stickerEditing, setStickerEditing] = useState(false);
  const [stickerDraft, setStickerDraft] = useState<NoteStickerConfig | null>(null);
  const [stylePreview, setStylePreview] = useState<NoteStyleDraft | null>(null);
  const [peelVeil, setPeelVeil] = useState<PeelVeilState | null>(null);
  const [contentMode, setContentMode] = useState<CardContentMode>('full');
  const [doneOrder, setDoneOrder] = useState<CardDoneOrder>('keep');
  const [undoBody, setUndoBody] = useState<string | null>(null);

  const residentRef = useRef(false);
  const cardModeRef = useRef(false);
  const noteRef = useRef<NoteItem | null>(note);
  const peelTimerRef = useRef<number | null>(null);
  const peelSeqRef = useRef(0);
  const rememberTimerRef = useRef<number | null>(null);

  residentRef.current = resident;
  cardModeRef.current = cardMode;
  noteRef.current = note;

  // 每次切换或首次打开便签时，从本机布局表查询是否常驻桌面纸卡
  useEffect(() => {
    let alive = true;
    setAppearanceOpen(false);
    setStickerEditing(false);
    setStickerDraft(null);
    setStylePreview(null);
    setUndoBody(null);
    if (isStack) {
      residentRef.current = true;
      cardModeRef.current = true;
      setResident(true);
      setCardMode(true);
      return () => {
        alive = false;
      };
    }
    if (!activeNoteId) {
      return () => {
        alive = false;
      };
    }
    void notes
      .desktop(activeNoteId, 'read')
      .then((isResident) => {
        if (!alive) return;
        residentRef.current = isResident;
        cardModeRef.current = isResident;
        setResident(isResident);
        setCardMode(isResident);
      })
      .catch(() => {
        if (!alive) return;
        residentRef.current = false;
        cardModeRef.current = false;
        setResident(false);
        setCardMode(false);
      });
    return () => {
      alive = false;
    };
  }, [activeNoteId, isStack]);

  // 常驻纸卡移动/缩放后防抖落盘本机坐标与净尺寸（卡组由 useNoteStack 独立持久化）
  useEffect(() => {
    if (isStack || !resident || !cardMode || !activeNoteId) return;
    let alive = true;
    const win = getCurrentWindow();
    const unlisteners: Array<() => void> = [];

    const scheduleRemember = () => {
      if (!alive || !residentRef.current || !cardModeRef.current) return;
      if (rememberTimerRef.current !== null) window.clearTimeout(rememberTimerRef.current);
      rememberTimerRef.current = window.setTimeout(() => {
        rememberTimerRef.current = null;
        if (!alive || !residentRef.current || !cardModeRef.current) return;
        void notes.desktop(activeNoteId, 'remember').catch(() => undefined);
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
  }, [activeNoteId, isStack, resident, cardMode]);

  useEffect(() => {
    return () => {
      if (peelTimerRef.current !== null) window.clearTimeout(peelTimerRef.current);
      if (rememberTimerRef.current !== null) window.clearTimeout(rememberTimerRef.current);
    };
  }, []);

  const triggerPeelFrom = useCallback(
    (prevColor: NoteColor, prevAppearance: NoteAppearance | undefined) => {
      const style = paperStyle({ color: prevColor, font: noteFont, appearance: prevAppearance }, bodySize);
      peelSeqRef.current += 1;
      setPeelVeil({ seq: peelSeqRef.current, style });
      if (peelTimerRef.current !== null) window.clearTimeout(peelTimerRef.current);
      peelTimerRef.current = window.setTimeout(() => {
        peelTimerRef.current = null;
        setPeelVeil(null);
      }, 240);
    },
    [bodySize, noteFont],
  );

  const enterCardMode = useCallback(async () => {
    if (!(await flushSave())) return;
    setAppearanceOpen(false);
    setStylePreview(null);
    try {
      await notes.desktop(activeNoteId, 'card');
      residentRef.current = true;
      cardModeRef.current = true;
      setResident(true);
      setCardMode(true);
    } catch {
      // ignore if window already unbound
    }
  }, [activeNoteId, flushSave]);

  const enterEditMode = useCallback(() => {
    setAppearanceOpen(false);
    setStylePreview(null);
    cardModeRef.current = false;
    setCardMode(false);
    if (residentRef.current) {
      void notes.desktop(activeNoteId, 'edit').catch(() => undefined);
    }
    window.requestAnimationFrame(onAfterEnterEdit);
  }, [activeNoteId, onAfterEnterEdit]);

  const returnToCardMode = useCallback(async () => {
    if (!(await flushSave())) return;
    setAppearanceOpen(false);
    setStylePreview(null);
    if (residentRef.current) {
      await notes.desktop(activeNoteId, 'return').catch(() => undefined);
      cardModeRef.current = true;
      setCardMode(true);
    }
  }, [activeNoteId, flushSave]);

  const resizePreset = useCallback(
    async (preset: CardSizePreset) => {
      if (!cardModeRef.current) {
        if (!(await flushSave())) return;
      }
      try {
        await notes.desktop(activeNoteId, preset);
        residentRef.current = true;
        cardModeRef.current = true;
        setResident(true);
        setCardMode(true);
      } catch {
        // ignore
      }
    },
    [activeNoteId, flushSave],
  );

  const currentAppearance = useMemo<NoteAppearance>(
    () => (note?.appearance?.version === 1 ? note.appearance : { version: 1 }),
    [note?.appearance],
  );

  const openAppearance = useCallback(() => {
    setStylePreview({
      color,
      font: noteFont,
      appearance: currentAppearance,
    });
    setAppearanceOpen(true);
  }, [color, currentAppearance, noteFont]);

  const previewAppearance = useCallback(
    (next: NoteStyleDraft) => {
      setStylePreview((prev) => {
        const oldColor = prev?.color ?? color;
        const oldApp = prev?.appearance ?? currentAppearance;
        const oldPat = paperOf(oldApp).pattern;
        const nextPat = paperOf(next.appearance).pattern;
        if (oldColor.toUpperCase() !== next.color.toUpperCase() || oldPat !== nextPat) {
          triggerPeelFrom(oldColor, oldApp);
        }
        return next;
      });
    },
    [color, currentAppearance, triggerPeelFrom],
  );

  const cancelAppearance = useCallback(() => {
    setAppearanceOpen(false);
    setStylePreview(null);
  }, []);

  const applyAppearance = useCallback(
    async (draft: NoteStyleDraft) => {
      const cur = noteRef.current;
      if (!cur) {
        setAppearanceOpen(false);
        setStylePreview(null);
        return;
      }
      const sameColor = draft.color.toUpperCase() === cur.color.toUpperCase();
      const sameFont = draft.font === (cur.font ?? '');
      const sameApp = JSON.stringify(draft.appearance) === JSON.stringify(cur.appearance ?? { version: 1 });
      if (sameColor && sameFont && sameApp) {
        setAppearanceOpen(false);
        setStylePreview(null);
        return;
      }
      const saved = await queueNoteWrite(cur.id, async () => {
        let latest = cur;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            return await notes.update({
              id: latest.id,
              expectedRevision: latest.revision,
              color: draft.color.toUpperCase() === latest.color.toUpperCase() ? undefined : draft.color,
              font: draft.font === (latest.font ?? '') ? undefined : draft.font,
              appearance: draft.appearance,
            });
          } catch (error) {
            if (!isNoteConflict(error) || attempt === 2) throw error;
            latest = await notes.get(cur.id);
          }
        }
        return latest;
      });
      onNoteUpdated(saved);
      setAppearanceOpen(false);
      setStylePreview(null);
    },
    [onNoteUpdated],
  );

  const setDefaultAppearance = useCallback(async (draft: NoteStyleDraft) => {
    await useSettingsStore.getState().update((s) => {
      s.notes.defaultColor = draft.color;
      s.notes.defaultNoteFont = draft.font;
      s.notes.defaultAppearance = draft.appearance;
    });
  }, []);

  const startStickerEdit = useCallback(() => {
    const activeSticker = stylePreview?.appearance.sticker ?? currentAppearance.sticker ?? null;
    if (!activeSticker) return;
    setAppearanceOpen(false);
    setStickerDraft(activeSticker);
    setStickerEditing(true);
  }, [currentAppearance.sticker, stylePreview?.appearance.sticker]);

  const cancelStickerEdit = useCallback(() => {
    setStickerEditing(false);
    setStickerDraft(null);
  }, []);

  const commitStickerEdit = useCallback(
    async (nextSticker: NoteStickerConfig | null) => {
      const baseDraft: NoteStyleDraft = stylePreview ?? {
        color,
        font: noteFont,
        appearance: currentAppearance,
      };
      const merged: NoteStyleDraft = {
        ...baseDraft,
        appearance: withSticker(baseDraft.appearance, nextSticker),
      };
      setStickerEditing(false);
      setStickerDraft(null);
      await applyAppearance(merged);
    },
    [applyAppearance, color, currentAppearance, noteFont, stylePreview],
  );

  const commitBatchBody = useCallback(
    async (transform: (body: string) => string, recordUndo: boolean) => {
      const cur = noteRef.current;
      if (!cur) return;
      const nextBody = transform(cur.body);
      if (nextBody === cur.body) return;
      const prevBody = cur.body;
      const saved = await queueNoteWrite(cur.id, async () => {
        let latest = cur;
        for (let attempt = 0; attempt < 3; attempt++) {
          const computed = attempt === 0 ? nextBody : transform(latest.body);
          if (computed === latest.body) return latest;
          try {
            const res = await notes.update({
              id: latest.id,
              expectedRevision: latest.revision,
              body: computed,
            });
            await syncSavedTriggers(res, latest.body);
            return res;
          } catch (error) {
            if (!isNoteConflict(error) || attempt === 2) throw error;
            latest = await notes.get(cur.id);
          }
        }
        return latest;
      });
      setUndoBody(recordUndo ? prevBody : null);
      onNoteUpdated(saved);
    },
    [onNoteUpdated],
  );

  const handleBatchAction = useCallback(
    (action: 'completeAll' | 'resetAll' | 'clearDone' | 'undo') => {
      if (action === 'undo') {
        if (undoBody === null) return;
        const restore = undoBody;
        void commitBatchBody(() => restore, false).catch(() => undefined);
        return;
      }
      const fn =
        action === 'completeAll'
          ? completeAllTodos
          : action === 'resetAll'
            ? resetAllTodos
            : clearDoneTodos;
      void commitBatchBody(fn, true).catch(() => undefined);
    },
    [commitBatchBody, undoBody],
  );

  const handleCardToggleTodo = useCallback(
    (lineIndex: number, inlineIndex?: number) => {
      const cur = noteRef.current;
      if (!cur) return;
      const soundOn = useSettingsStore.getState().settings?.notes?.reminderSound !== false;
      const prevBody = cur.body;
      void setNoteTodo(cur, lineIndex, inlineIndex)
        .then((saved) => {
          const prevDone = (cur.body.match(/\[[xX]\]/g) ?? []).length;
          const nextDone = (saved.body.match(/\[[xX]\]/g) ?? []).length;
          playTodoCheckTick(nextDone >= prevDone, soundOn);
          setUndoBody(prevBody);
          onNoteUpdated(saved);
        })
        .catch(() => undefined);
    },
    [onNoteUpdated],
  );

  const effectiveColor = stylePreview?.color ?? color;
  const effectiveFont = stylePreview?.font ?? noteFont;
  const baseAppearance = stylePreview?.appearance ?? note?.appearance;
  const effectiveAppearance =
    stickerEditing && stickerDraft
      ? withSticker(baseAppearance, stickerDraft)
      : baseAppearance;

  return {
    resident,
    residentRef,
    cardMode,
    cardModeRef,
    appearanceOpen,
    stickerEditing,
    stickerDraft,
    stylePreview,
    peelVeil,
    contentMode,
    doneOrder,
    canUndo: undoBody !== null,
    effectiveColor,
    effectiveFont,
    effectiveAppearance,
    setContentMode,
    setDoneOrder,
    setStickerDraft,
    startStickerEdit,
    cancelStickerEdit,
    commitStickerEdit,
    triggerPeelFrom,
    enterCardMode,
    enterEditMode,
    returnToCardMode,
    resizePreset,
    openAppearance,
    previewAppearance,
    cancelAppearance,
    applyAppearance,
    setDefaultAppearance,
    handleCardToggleTodo,
    handleBatchAction,
  };
}
