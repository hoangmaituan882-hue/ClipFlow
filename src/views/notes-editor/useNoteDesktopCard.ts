import { getCurrentWindow } from '@tauri-apps/api/window';
import type { CSSProperties } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { notes } from '@/lib/ipc';
import { useSettingsStore } from '@/lib/settings';
import type { NoteAppearance, NoteColor, NoteItem, NoteStickerConfig } from '@/lib/types';

import type { NoteStyleDraft } from '../notes/NoteAppearancePopover';
import { paperOf, paperStyle } from '../notes/notePaper';
import { toggleTodoLine } from '../notes/noteMarkdown';
import { playTodoCheckTick } from '../notes/noteSound';
import { withSticker } from '../notes/noteStickers';
import { isNoteConflict, queueNoteWrite, syncSavedTriggers } from '../notes/noteTodoActions';
import {
  clearDoneTodos,
  completeAllTodos,
  resetAllTodos,
  type CardContentMode,
  type CardDoneOrder,
} from '../notes/noteTodoBatch';
import type { CardSizePreset } from './NoteCardModeView';
import {
  readCardPrefs,
  resolveDefaultCardContentMode,
  resolveDefaultCardDoneOrder,
  writeCardPrefs,
} from './todoChecklistModel';

export interface UseNoteDesktopCardOptions {
  activeNoteId: string;
  isStack?: boolean;
  note: NoteItem | null;
  color: NoteColor;
  noteFont: string;
  bodySize: number;
  flushSave: () => Promise<boolean>;
  onOptimisticBody?: (noteId: string, nextBody: string) => void;
  onNoteUpdated: (saved: NoteItem) => void;
  onAfterEnterEdit: () => void;
}

export interface PeelVeilState {
  seq: number;
  style: CSSProperties;
}

export interface CardModeTransitionState {
  kind: 'to-card' | 'to-edit' | 'preset';
  seq: number;
}

export function useNoteDesktopCard({
  activeNoteId,
  isStack = false,
  note,
  color,
  noteFont,
  bodySize,
  flushSave,
  onOptimisticBody,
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
  const [modeTransition, setModeTransition] = useState<CardModeTransitionState | null>(null);
  const [contentMode, setContentModeState] = useState<CardContentMode>('full');
  const [doneOrder, setDoneOrderState] = useState<CardDoneOrder>('keep');
  const [undoBody, setUndoBody] = useState<string | null>(null);

  const residentRef = useRef(false);
  const cardModeRef = useRef(false);
  const noteRef = useRef<NoteItem | null>(note);
  const prefsInitNoteIdRef = useRef<string | null>(null);
  const optimisticPendingRef = useRef(0);
  const optimisticBodyRef = useRef<{ noteId: string; body: string } | null>(null);
  const committedRevRef = useRef<{ noteId: string; revision: number } | null>(null);
  const peelTimerRef = useRef<number | null>(null);
  const peelSeqRef = useRef(0);
  const modeTransTimerRef = useRef<number | null>(null);
  const modeTransSeqRef = useRef(0);
  const rememberTimerRef = useRef<number | null>(null);

  residentRef.current = resident;
  cardModeRef.current = cardMode;
  noteRef.current = note;
  if (note) {
    if (
      !committedRevRef.current ||
      committedRevRef.current.noteId !== note.id ||
      note.revision > committedRevRef.current.revision
    ) {
      committedRevRef.current = { noteId: note.id, revision: note.revision };
    }
  } else {
    committedRevRef.current = null;
  }

  // 便签内容加载就绪时恢复每条便签的卡片视图偏好；无手动记录时，以待办为主的便签默认启用清单卡片 UI
  useEffect(() => {
    if (!activeNoteId || !note || note.id !== activeNoteId) return;
    if (prefsInitNoteIdRef.current === activeNoteId) return;
    prefsInitNoteIdRef.current = activeNoteId;
    const stored = readCardPrefs(activeNoteId);
    const nextMode = resolveDefaultCardContentMode(note.body, stored);
    const nextOrder = resolveDefaultCardDoneOrder(nextMode, stored);
    setContentModeState(nextMode);
    setDoneOrderState(nextOrder);
  }, [activeNoteId, note]);

  const setContentMode = useCallback(
    (mode: CardContentMode) => {
      setContentModeState(mode);
      if (!activeNoteId) return;
      const stored = readCardPrefs(activeNoteId);
      writeCardPrefs(activeNoteId, { contentMode: mode });
      if (!stored?.doneOrder) {
        setDoneOrderState(resolveDefaultCardDoneOrder(mode, null));
      }
    },
    [activeNoteId],
  );

  const setDoneOrder = useCallback(
    (order: CardDoneOrder) => {
      setDoneOrderState(order);
      if (!activeNoteId) return;
      writeCardPrefs(activeNoteId, { doneOrder: order });
    },
    [activeNoteId],
  );

  // 每次切换或首次打开便签时，从本机布局表查询是否常驻桌面纸卡
  useEffect(() => {
    let alive = true;
    setAppearanceOpen(false);
    setStickerEditing(false);
    setStickerDraft(null);
    setStylePreview(null);
    setUndoBody(null);
    optimisticPendingRef.current = 0;
    optimisticBodyRef.current = null;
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
      if (modeTransTimerRef.current !== null) window.clearTimeout(modeTransTimerRef.current);
      if (rememberTimerRef.current !== null) window.clearTimeout(rememberTimerRef.current);
    };
  }, []);

  const triggerModeTransition = useCallback((kind: CardModeTransitionState['kind']) => {
    modeTransSeqRef.current += 1;
    setModeTransition({ kind, seq: modeTransSeqRef.current });
    if (modeTransTimerRef.current !== null) window.clearTimeout(modeTransTimerRef.current);
    const ms = kind === 'to-card' ? 340 : 260;
    modeTransTimerRef.current = window.setTimeout(() => {
      modeTransTimerRef.current = null;
      setModeTransition(null);
    }, ms);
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
    if (activeNoteId) {
      const stored = readCardPrefs(activeNoteId);
      if (!stored?.contentMode) {
        const nextMode = resolveDefaultCardContentMode(noteRef.current?.body ?? '', null);
        setContentModeState(nextMode);
        if (!stored?.doneOrder) {
          setDoneOrderState(resolveDefaultCardDoneOrder(nextMode, null));
        }
      }
    }
    try {
      await notes.desktop(activeNoteId, 'card');
      residentRef.current = true;
      cardModeRef.current = true;
      setResident(true);
      setCardMode(true);
      triggerModeTransition('to-card');
    } catch {
      // ignore if window already unbound
    }
  }, [activeNoteId, flushSave, triggerModeTransition]);

  const enterEditMode = useCallback(() => {
    setAppearanceOpen(false);
    setStylePreview(null);
    cardModeRef.current = false;
    setCardMode(false);
    triggerModeTransition('to-edit');
    if (residentRef.current) {
      void notes.desktop(activeNoteId, 'edit').catch(() => undefined);
    }
    window.requestAnimationFrame(onAfterEnterEdit);
  }, [activeNoteId, onAfterEnterEdit, triggerModeTransition]);

  const returnToCardMode = useCallback(async () => {
    if (!(await flushSave())) return;
    setAppearanceOpen(false);
    setStylePreview(null);
    if (residentRef.current) {
      await notes.desktop(activeNoteId, 'return').catch(() => undefined);
      cardModeRef.current = true;
      setCardMode(true);
      triggerModeTransition('to-card');
    }
  }, [activeNoteId, flushSave, triggerModeTransition]);

  const resizePreset = useCallback(
    async (preset: CardSizePreset) => {
      const wasCard = cardModeRef.current;
      if (!wasCard) {
        if (!(await flushSave())) return;
      }
      try {
        await notes.desktop(activeNoteId, preset);
        residentRef.current = true;
        cardModeRef.current = true;
        setResident(true);
        setCardMode(true);
        triggerModeTransition(wasCard ? 'preset' : 'to-card');
      } catch {
        // ignore
      }
    },
    [activeNoteId, flushSave, triggerModeTransition],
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
      const baseBody =
        optimisticBodyRef.current?.noteId === cur.id ? optimisticBodyRef.current.body : cur.body;
      const nextBody = transform(baseBody);
      if (nextBody === baseBody) return;
      const targetId = cur.id;
      const prevBody = baseBody;

      // 立即乐观更新界面（< 1ms 触发动效），写库在串行队列内基于最新 revision 落盘
      setUndoBody(recordUndo ? prevBody : null);
      optimisticPendingRef.current += 1;
      optimisticBodyRef.current = { noteId: targetId, body: nextBody };
      onOptimisticBody?.(targetId, nextBody);

      try {
        const saved = await queueNoteWrite(targetId, async () => {
          const baseRev =
            committedRevRef.current?.noteId === targetId
              ? committedRevRef.current.revision
              : cur.revision;
          let latest: NoteItem = { ...cur, body: prevBody, revision: baseRev };
          for (let attempt = 0; attempt < 3; attempt++) {
            const computed = attempt === 0 ? nextBody : transform(latest.body);
            if (computed === latest.body) return latest;
            try {
              const res = await notes.update({
                id: latest.id,
                expectedRevision: latest.revision,
                body: computed,
              });
              committedRevRef.current = { noteId: res.id, revision: res.revision };
              await syncSavedTriggers(res, latest.body);
              return res;
            } catch (error) {
              if (!isNoteConflict(error) || attempt === 2) throw error;
              latest = await notes.get(targetId);
              committedRevRef.current = { noteId: latest.id, revision: latest.revision };
            }
          }
          return latest;
        });
        optimisticPendingRef.current = Math.max(0, optimisticPendingRef.current - 1);
        if (optimisticPendingRef.current === 0) {
          optimisticBodyRef.current = null;
          onNoteUpdated(saved);
        }
      } catch (error) {
        optimisticPendingRef.current = Math.max(0, optimisticPendingRef.current - 1);
        if (optimisticPendingRef.current === 0) {
          optimisticBodyRef.current = null;
          void notes
            .get(targetId)
            .then((fresh) => {
              committedRevRef.current = { noteId: fresh.id, revision: fresh.revision };
              onNoteUpdated(fresh);
            })
            .catch(() => undefined);
        }
        throw error;
      }
    },
    [onNoteUpdated, onOptimisticBody],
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
      const targetId = cur.id;
      const baseBody =
        optimisticBodyRef.current?.noteId === targetId ? optimisticBodyRef.current.body : cur.body;
      const nextBody = toggleTodoLine(baseBody, lineIndex, inlineIndex);
      if (nextBody === baseBody) return;

      const prevLine = baseBody.split(/\r?\n/)[lineIndex] ?? '';
      const nextLine = nextBody.split(/\r?\n/)[lineIndex] ?? '';
      const checked = nextLine.split(/\[[xX]\]/).length > prevLine.split(/\[[xX]\]/).length;

      // 零等待乐观响应：点击当帧即刻播音效与动画，快速连点多项零 note_conflict 阻塞
      const soundOn = useSettingsStore.getState().settings?.notes?.reminderSound !== false;
      playTodoCheckTick(checked, soundOn);
      setUndoBody(baseBody);
      optimisticPendingRef.current += 1;
      optimisticBodyRef.current = { noteId: targetId, body: nextBody };
      onOptimisticBody?.(targetId, nextBody);

      void queueNoteWrite(targetId, async () => {
        let expectedRevision =
          committedRevRef.current?.noteId === targetId
            ? committedRevRef.current.revision
            : cur.revision;
        let expectedLineText = prevLine;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const saved = await notes.setTodo({
              noteId: targetId,
              originalLineIndex: lineIndex,
              inlineIndex,
              checked,
              expectedLineText,
              expectedRevision,
            });
            committedRevRef.current = { noteId: saved.id, revision: saved.revision };
            await syncSavedTriggers(saved, baseBody);
            return saved;
          } catch (error) {
            if (!isNoteConflict(error) || attempt === 1) throw error;
            const latest = await notes.get(targetId);
            committedRevRef.current = { noteId: latest.id, revision: latest.revision };
            expectedRevision = latest.revision;
            expectedLineText = latest.body.split(/\r?\n/)[lineIndex] ?? expectedLineText;
          }
        }
        return noteRef.current ?? cur;
      })
        .then((saved) => {
          optimisticPendingRef.current = Math.max(0, optimisticPendingRef.current - 1);
          if (optimisticPendingRef.current === 0) {
            optimisticBodyRef.current = null;
            onNoteUpdated(saved);
          }
        })
        .catch(() => {
          optimisticPendingRef.current = Math.max(0, optimisticPendingRef.current - 1);
          if (optimisticPendingRef.current === 0) {
            optimisticBodyRef.current = null;
            void notes
              .get(targetId)
              .then((fresh) => {
                committedRevRef.current = { noteId: fresh.id, revision: fresh.revision };
                onNoteUpdated(fresh);
              })
              .catch(() => undefined);
          }
        });
    },
    [onNoteUpdated, onOptimisticBody],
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
    modeTransition,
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
