// Hold My Notes 1:1 独立浮动贴纸编辑窗（notes-editor-{id}）：
// - 顶栏：双圆点 + 标题 + 上一条/下一条圆钮（Ctrl+[ / Ctrl+]）+ 网格/Markdown 预览/置顶
// - 正文：实时富文本 + 标题（# / ## / ###）+ 可点击链接 + 圆角方框待办 + 选区深色气泡（H1 H2 H3 | B I U | 🔗）
// - 底栏：紧凑色点循环/调色板弹层 + 待办 + 「Aa」展开式格式与单条便签字体工具栏 + 垃圾桶 / ✓ Complete / Close

import '../notes/notes-fonts.css';
import './notes-editor.css';

import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  ArrowDownToLine,
  ArrowLeft,
  ArrowLeftToLine,
  ArrowRight,
  ArrowRightToLine,
  CheckCircle2,
  Eye,
  Grip,
  ListTodo,
  Palette,
  Pencil,
  Pin,
  Plus,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { notes } from '@/lib/ipc';
import { windowLabel } from '@/lib/platform';
import { useSettingsStore } from '@/lib/settings';
import type { EditorMotionPayload, NoteColor, NoteDockEdge, NoteItem, NotePresetColor } from '@/lib/types';

import { NoteFormatToolbar } from '../notes/NoteFormatToolbar';
import { NoteMarkdown } from '../notes/NoteMarkdownView';
import {
  NoteRichEditor,
  type NoteRichEditorHandle,
  type RichFormatState,
} from '../notes/NoteRichEditor';
import { parseTodoStats, toggleTodoLine } from '../notes/noteMarkdown';
import {
  buildPaletteList,
  isHexColor,
  noteBodySizePx,
  noteBodyWeight,
  paletteOf,
  resolveNoteFont,
} from '../notes/noteTheme';

const AUTOSAVE_MS = 250;

const EMPTY_FMT: RichFormatState = {
  blockType: 'body',
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  bullet: false,
  todo: false,
  hasLink: false,
};

export default function NoteEditorView() {
  const { t } = useTranslation();
  const settings = useSettingsStore((s) => s.settings);
  const initialNoteId = useMemo(() => windowLabel().replace(/^notes-editor-/, ''), []);
  const isMac = useMemo(() => navigator.userAgent.toLowerCase().includes('mac'), []);

  const [activeNoteId, setActiveNoteId] = useState<string>(initialNoteId);
  const [openNotes, setOpenNotes] = useState<NoteItem[]>([]);
  const [note, setNote] = useState<NoteItem | null>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [color, setColor] = useState<NoteColor>('green');
  const [noteFont, setNoteFont] = useState('');
  const [pinned, setPinned] = useState(false);
  const [previewMode, setPreviewMode] = useState(false);
  const [formatBarOpen, setFormatBarOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [formatState, setFormatState] = useState<RichFormatState>(EMPTY_FMT);
  const [motion, setMotion] = useState<EditorMotionPayload | null>(null);
  const [focusPulse, setFocusPulse] = useState(false);
  const [cycleSlide, setCycleSlide] = useState<{ dir: 1 | -1; seq: number } | null>(null);

  const titleRef = useRef<HTMLInputElement>(null);
  const richRef = useRef<NoteRichEditorHandle>(null);
  const paletteWrapRef = useRef<HTMLDivElement>(null);
  const dirtyRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const selfSaveRef = useRef<{ id: string; at: number }>({ id: '', at: 0 });
  const activeNoteIdRef = useRef(activeNoteId);
  activeNoteIdRef.current = activeNoteId;
  const draftRef = useRef({
    title: '',
    body: '',
    color: 'green' as NoteColor,
    font: '',
    pinned: false,
  });

  const bodyFont = resolveNoteFont(
    noteFont,
    settings?.notes?.fontStyle,
    settings?.notes?.customFont,
  );
  const bodySize = noteBodySizePx(settings?.notes?.fontSize);
  const bodyWeight = noteBodyWeight(settings?.notes?.fontWeight);
  const handleWeightChange = useCallback((w: number) => {
    void useSettingsStore.getState().update((d) => {
      d.notes.fontWeight = w;
    });
  }, []);
  const paletteChoices = useMemo(
    () => buildPaletteList(settings?.notes?.customPalette),
    [settings?.notes?.customPalette],
  );
  const activeEdge: NoteDockEdge = motion?.edge ?? settings?.notes?.dockEdge ?? 'right';

  const loadOpenNotes = useCallback(() => {
    void notes
      .list({ status: 'active' })
      .then((list) => setOpenNotes(list))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    loadOpenNotes();
  }, [loadOpenNotes]);

  useEffect(() => {
    if (!paletteOpen) return;
    const onDown = (e: MouseEvent) => {
      if (paletteWrapRef.current && !paletteWrapRef.current.contains(e.target as Node)) {
        setPaletteOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [paletteOpen]);

  const hydrateFromNote = useCallback((item: NoteItem, autoFocus: boolean) => {
    setNote(item);
    setTitle(item.title);
    setBody(item.body);
    setColor(item.color);
    setNoteFont(item.font ?? '');
    setPinned(item.pinned);
    draftRef.current = {
      title: item.title,
      body: item.body,
      color: item.color,
      font: item.font ?? '',
      pinned: item.pinned,
    };
    const wantPreview =
      Boolean(useSettingsStore.getState().settings?.notes?.markdownPreview) &&
      item.body.trim().length > 0;
    setPreviewMode(wantPreview);
    if (autoFocus && !wantPreview) {
      window.requestAnimationFrame(() => {
        if (!item.title && !item.body) {
          titleRef.current?.focus();
        } else {
          richRef.current?.focus(true);
        }
      });
    }
  }, []);

  useEffect(() => {
    let active = true;
    void notes
      .get(initialNoteId)
      .then((item) => {
        if (!active) return;
        hydrateFromNote(item, true);
      })
      .catch(() => {
        void notes.closeEditor(initialNoteId, false);
      });
    return () => {
      active = false;
    };
  }, [hydrateFromNote, initialNoteId]);

  useEvent('notes-editor-motion', (payload) => {
    if (payload.phase === 'focus-pulse') {
      setFocusPulse(true);
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
      pulseTimerRef.current = window.setTimeout(() => {
        pulseTimerRef.current = null;
        setFocusPulse(false);
      }, 240);
      return;
    }
    setMotion(payload);
  });

  useEvent('notes-changed', (payload) => {
    const curId = activeNoteIdRef.current;
    // 跳过自身 450ms 内落盘引起的回声广播，避免打字期间重复查询 SQLite 与触发整窗重渲染
    const isSelfEcho =
      typeof payload === 'string' &&
      payload === curId &&
      selfSaveRef.current.id === curId &&
      performance.now() - selfSaveRef.current.at < 450;
    if (isSelfEcho) return;

    loadOpenNotes();
    if (dirtyRef.current) return;
    void notes
      .get(curId)
      .then((item) => {
        if (activeNoteIdRef.current !== curId) return;
        setNote(item);
        setTitle(item.title);
        setBody(item.body);
        setColor(item.color);
        setNoteFont(item.font ?? '');
        setPinned(item.pinned);
        draftRef.current = {
          title: item.title,
          body: item.body,
          color: item.color,
          font: item.font ?? '',
          pinned: item.pinned,
        };
      })
      .catch(() => undefined);
  });

  const flushSave = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    const id = activeNoteIdRef.current;
    const d = draftRef.current;
    try {
      selfSaveRef.current = { id, at: performance.now() };
      const updated = await notes.update({
        id,
        title: d.title,
        body: d.body,
        color: d.color,
        font: d.font,
        pinned: d.pinned,
      });
      if (activeNoteIdRef.current === id) {
        setNote(updated);
      }
    } catch {
      // ignore
    }
  }, []);

  const scheduleSave = useCallback(() => {
    dirtyRef.current = true;
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void flushSave();
    }, AUTOSAVE_MS);
  }, [flushSave]);

  const applyBodyChange = useCallback(
    (next: string) => {
      setBody(next);
      draftRef.current.body = next;
      scheduleSave();
    },
    [scheduleSave],
  );

  const handleToggleTodoPreview = useCallback(
    (lineIndex: number) => {
      const next = toggleTodoLine(draftRef.current.body, lineIndex);
      if (next === draftRef.current.body) return;
      setBody(next);
      draftRef.current.body = next;
      dirtyRef.current = true;
      void flushSave();
    },
    [flushSave],
  );

  const ensureEditThen = useCallback(
    (action: () => void) => {
      if (previewMode) {
        setPreviewMode(false);
        window.requestAnimationFrame(action);
      } else {
        action();
      }
    },
    [previewMode],
  );

  const handleInsertTodo = useCallback(() => {
    ensureEditThen(() => richRef.current?.insertTodo());
  }, [ensureEditThen]);

  const cycleNote = useCallback(
    async (dir: 1 | -1) => {
      await flushSave();
      let list = openNotes;
      if (list.length <= 1) {
        try {
          list = await notes.list({ status: 'active' });
          setOpenNotes(list);
        } catch {
          return;
        }
      }
      if (list.length <= 1) return;

      const curIdx = list.findIndex((n) => n.id === activeNoteIdRef.current);
      const nextIdx =
        curIdx < 0
          ? dir > 0
            ? 0
            : list.length - 1
          : (curIdx + dir + list.length) % list.length;
      const target = list[nextIdx];
      if (!target || target.id === activeNoteIdRef.current) return;

      try {
        const switched = await notes.switchEditor(target.id);
        activeNoteIdRef.current = switched.id;
        setActiveNoteId(switched.id);
        setPaletteOpen(false);
        setCycleSlide((prev) => ({ dir, seq: (prev?.seq ?? 0) + 1 }));
        hydrateFromNote(switched, false);
      } catch {
        // ignore
      }
    },
    [flushSave, hydrateFromNote, openNotes],
  );

  useEffect(() => {
    const onBeforeUnload = () => {
      void flushSave();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    };
  }, [flushSave]);

  const handleClose = useCallback(async () => {
    await flushSave();
    await notes.closeEditor(activeNoteIdRef.current, true);
  }, [flushSave]);

  const handleTogglePin = useCallback(async () => {
    const next = !pinned;
    setPinned(next);
    draftRef.current.pinned = next;
    try {
      const updated = await notes.update({ id: activeNoteIdRef.current, pinned: next });
      setNote(updated);
    } catch {
      // ignore
    }
  }, [pinned]);

  const handleColorPick = useCallback(async (next: NoteColor) => {
    setColor(next);
    draftRef.current.color = next;
    try {
      const updated = await notes.update({ id: activeNoteIdRef.current, color: next });
      setNote(updated);
    } catch {
      // ignore
    }
  }, []);

  const handleCycleColor = useCallback(() => {
    const idx = paletteChoices.indexOf(color);
    const next = paletteChoices[(idx + 1) % paletteChoices.length] ?? 'green';
    void handleColorPick(next);
  }, [color, handleColorPick, paletteChoices]);

  const handleFontPick = useCallback(async (nextFont: string) => {
    setNoteFont(nextFont);
    draftRef.current.font = nextFont;
    try {
      const updated = await notes.update({ id: activeNoteIdRef.current, font: nextFont });
      setNote(updated);
    } catch {
      // ignore
    }
  }, []);

  const handleCustomHexPick = useCallback(
    async (rawHex: string) => {
      if (!isHexColor(rawHex)) return;
      const hex = rawHex.toUpperCase();
      await handleColorPick(hex);
      void useSettingsStore
        .getState()
        .update((d) => {
          const list = d.notes.customPalette ?? [];
          if (!list.includes(hex)) {
            d.notes.customPalette = [...list.slice(-5), hex];
          }
        })
        .catch(() => undefined);
    },
    [handleColorPick],
  );

  const handleMarkComplete = useCallback(async () => {
    await flushSave();
    const curId = activeNoteIdRef.current;
    const nextStatus = note?.status === 'archived' ? 'active' : 'archived';
    await notes.setStatus([curId], nextStatus);
    if (nextStatus === 'archived') {
      await notes.closeEditor(curId, true);
    }
  }, [flushSave, note?.status]);

  const handleDelete = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    dirtyRef.current = false;
    await notes.remove([activeNoteIdRef.current]);
  }, []);

  const handleDragPointerDown = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, textarea, label, [contenteditable="true"], dialog')) return;
    e.preventDefault();
    void notes.startEditorDrag(activeNoteIdRef.current).catch(() => undefined);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // 若原生 <dialog>（如链接弹窗）正打开，不截获 Escape
      if (document.querySelector('dialog[open]')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (paletteOpen) {
          setPaletteOpen(false);
        } else {
          void handleClose();
        }
      } else if (
        ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === '[' || e.code === 'BracketLeft')) ||
        (e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowLeft')
      ) {
        e.preventDefault();
        void cycleNote(-1);
      } else if (
        ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === ']' || e.code === 'BracketRight')) ||
        (e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'ArrowRight')
      ) {
        e.preventDefault();
        void cycleNote(1);
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        setPreviewMode((v) => !v);
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        void handleMarkComplete();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cycleNote, handleClose, handleMarkComplete, paletteOpen]);

  const pal = paletteOf(color);
  const todoStats = useMemo(() => parseTodoStats(body), [body]);
  const canCycle = openNotes.length > 1;
  const prevShortcut = isMac ? '⌘[' : 'Ctrl+[';
  const nextShortcut = isMac ? '⌘]' : 'Ctrl+]';

  const cardMotionStyle = useMemo<React.CSSProperties>(() => {
    const base: React.CSSProperties = {
      backgroundColor: pal.bg,
      color: pal.ink,
    };
    if (!motion) return base;

    const easeQuint = 'cubic-bezier(0.22, 1, 0.36, 1)';
    const edgeOrigin =
      motion.edge === 'left'
        ? 'top left'
        : motion.edge === 'bottom'
          ? 'bottom center'
          : 'top right';
    const edgeRadius =
      motion.edge === 'left'
        ? '0 14px 14px 0'
        : motion.edge === 'bottom'
          ? '14px 14px 0 0'
          : '14px 0 0 14px';
    const dockHoverOrigin =
      motion.edge === 'left'
        ? 'left center'
        : motion.edge === 'bottom'
          ? 'bottom center'
          : 'right center';
    const dockHoverRadius =
      motion.edge === 'left'
        ? '6px 14px 14px 6px'
        : motion.edge === 'bottom'
          ? '14px 14px 6px 6px'
          : '14px 6px 6px 14px';

    switch (motion.phase) {
      case 'morph-prep':
        return {
          ...base,
          transformOrigin: edgeOrigin,
          transform: `scale(${motion.scaleX}, ${motion.scaleY})`,
          borderRadius: edgeRadius,
          opacity: 0.96,
          transition: 'none',
        };
      case 'morph-in':
        return {
          ...base,
          transformOrigin: edgeOrigin,
          transform: 'scale(1, 1)',
          borderRadius: '16px',
          opacity: 1,
          transition: `transform ${motion.durationMs}ms ${easeQuint}, border-radius ${motion.durationMs}ms ${easeQuint}, opacity 75ms ease-out, box-shadow 260ms ease, background-color 220ms ${easeQuint}`,
        };
      case 'pop-prep':
        return {
          ...base,
          transformOrigin: 'center center',
          transform: `scale(${motion.scaleX}, ${motion.scaleY})`,
          opacity: 0,
          transition: 'none',
        };
      case 'pop-in':
        return {
          ...base,
          transformOrigin: 'center center',
          transform: 'scale(1, 1)',
          opacity: 1,
          transition: `transform ${motion.durationMs}ms ${easeQuint}, opacity 85ms ease-out, background-color 220ms ${easeQuint}`,
        };
      case 'tear-off':
        return {
          ...base,
          transformOrigin: 'center top',
          transform: 'scale(1.015)',
          opacity: 1,
          transition: `transform 170ms ${easeQuint}, box-shadow 170ms ease, background-color 220ms ${easeQuint}`,
        };
      case 'dragging':
        return {
          ...base,
          transformOrigin: 'center top',
          transform: `scale(1.015) rotate(${motion.tiltDeg.toFixed(2)}deg)`,
          opacity: 1,
          transition: `transform 105ms ${easeQuint}, box-shadow 150ms ease, background-color 220ms ${easeQuint}`,
        };
      case 'dock-hover':
        return {
          ...base,
          transformOrigin: dockHoverOrigin,
          transform: `scale(${motion.scaleX}, ${motion.scaleY})`,
          borderRadius: dockHoverRadius,
          opacity: 0.94,
          transition: `transform ${motion.durationMs}ms ${easeQuint}, border-radius 150ms ease, opacity 120ms ease, box-shadow 150ms ease`,
        };
      case 'dock-leave':
      case 'settle':
        return {
          ...base,
          transformOrigin: 'center center',
          transform: 'scale(1, 1) rotate(0deg)',
          borderRadius: '16px',
          opacity: 1,
          transition: `transform ${motion.durationMs}ms ${easeQuint}, border-radius 160ms ease, box-shadow 180ms ease, background-color 220ms ${easeQuint}`,
        };
      case 'morph-out':
        return {
          ...base,
          transformOrigin: edgeOrigin,
          transform: `scale(${motion.scaleX}, ${motion.scaleY})`,
          borderRadius: edgeRadius,
          opacity: 0,
          transition: `transform ${motion.durationMs}ms ${easeQuint}, border-radius ${motion.durationMs}ms ease, opacity ${Math.max(
            120,
            motion.durationMs - 30,
          )}ms ease-out`,
        };
      default:
        return base;
    }
  }, [motion, pal.bg, pal.ink]);

  const isLifted = motion?.phase === 'dragging' || motion?.phase === 'tear-off';
  const isDockHover = motion?.phase === 'dock-hover';
  const isMorphing = motion?.phase === 'morph-prep' || motion?.phase === 'morph-out';
  const DockIcon =
    activeEdge === 'bottom'
      ? ArrowDownToLine
      : activeEdge === 'left'
        ? ArrowLeftToLine
        : ArrowRightToLine;

  const slideClass = cycleSlide
    ? cycleSlide.dir > 0
      ? ' is-cycle-next'
      : ' is-cycle-prev'
    : '';

  return (
    <div className="hmn-editor-shell">
      <div
        className={`hmn-editor-card${pinned ? ' is-widget' : ''}${isLifted ? ' is-lifted' : ''}${
          isDockHover ? ' is-dock-hover' : ''
        }${isMorphing ? ' is-morphing' : ''}${focusPulse ? ' is-focus-pulse' : ''}${
          pal.isDark ? ' is-dark-card' : ''
        }`}
        style={cardMotionStyle}
      >
        {/* 顶栏 */}
        <header className="hmn-editor-header" onPointerDown={handleDragPointerDown}>
          <div className="hmn-editor-dots">
            <button
              type="button"
              className="hmn-editor-dot hmn-editor-dot--close"
              title={t('notes.close')}
              aria-label={t('notes.close')}
              onClick={() => void handleClose()}
            />
            <button
              type="button"
              className="hmn-editor-dot hmn-editor-dot--list"
              title={t('notes.allNotes')}
              aria-label={t('notes.allNotes')}
              onClick={() => void notes.openManager(activeNoteId)}
            />
          </div>

          <input
            ref={titleRef}
            key={cycleSlide ? `t-${cycleSlide.seq}` : 't-init'}
            type="text"
            className={`hmn-editor-title${slideClass}`}
            value={title}
            placeholder={t('notes.untitled')}
            onChange={(e) => {
              const v = e.target.value;
              setTitle(v);
              draftRef.current.title = v;
              scheduleSave();
            }}
            onBlur={() => void flushSave()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                setPreviewMode(false);
                window.requestAnimationFrame(() => richRef.current?.focus(true));
              }
            }}
          />

          <div className="hmn-editor-meta">
            {todoStats.total > 0 && (
              <span className="hmn-editor-todo-pill" title={t('notes.todoProgress')}>
                {todoStats.done}/{todoStats.total}
              </span>
            )}
            <button
              type="button"
              className={`hmn-editor-cycle-btn${!canCycle ? ' is-disabled' : ''}`}
              aria-label={`${t('notes.prevNote')} (${prevShortcut})`}
              aria-disabled={!canCycle}
              data-tip={`${t('notes.prevNote')}  ${prevShortcut}`}
              onClick={() => {
                if (canCycle) void cycleNote(-1);
              }}
            >
              <ArrowLeft size={11.5} strokeWidth={2.1} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={`hmn-editor-cycle-btn${!canCycle ? ' is-disabled' : ''}`}
              aria-label={`${t('notes.nextNote')} (${nextShortcut})`}
              aria-disabled={!canCycle}
              data-tip={`${t('notes.nextNote')}  ${nextShortcut}`}
              onClick={() => {
                if (canCycle) void cycleNote(1);
              }}
            >
              <ArrowRight size={11.5} strokeWidth={2.1} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="hmn-editor-icon-btn"
              title={t('notes.allNotes')}
              aria-label={t('notes.allNotes')}
              onClick={() => void notes.openManager(activeNoteId)}
            >
              <Grip size={13.5} strokeWidth={1.9} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={`hmn-editor-icon-btn${previewMode ? ' is-active' : ''}`}
              title={previewMode ? t('notes.editMarkdown') : t('notes.previewMarkdown')}
              aria-label={previewMode ? t('notes.editMarkdown') : t('notes.previewMarkdown')}
              onClick={() => setPreviewMode((v) => !v)}
            >
              {previewMode ? (
                <Pencil size={13} strokeWidth={1.9} aria-hidden="true" />
              ) : (
                <Eye size={13.5} strokeWidth={1.9} aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              className={`hmn-editor-pin${pinned ? ' is-pinned' : ''}`}
              title={pinned ? t('notes.unpin') : t('notes.pin')}
              aria-label={pinned ? t('notes.unpin') : t('notes.pin')}
              onClick={() => void handleTogglePin()}
            >
              <Pin size={13.5} strokeWidth={1.85} aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* 正文区 */}
        <div
          key={cycleSlide ? `b-${cycleSlide.seq}` : 'b-init'}
          className={`hmn-editor-body-wrap${slideClass}`}
        >
          {previewMode ? (
            <NoteMarkdown
              body={body}
              fontFamily={bodyFont}
              fontSize={bodySize}
              fontWeight={bodyWeight}
              emptyPlaceholder={t('notes.bodyPlaceholder')}
              onToggleTodo={handleToggleTodoPreview}
              onDoubleClick={() => {
                setPreviewMode(false);
                window.requestAnimationFrame(() => richRef.current?.focus(true));
              }}
            />
          ) : (
            <NoteRichEditor
              ref={richRef}
              value={body}
              fontFamily={bodyFont}
              fontSize={bodySize}
              fontWeight={bodyWeight}
              placeholder={t('notes.bodyPlaceholder')}
              onChange={applyBodyChange}
              onBlur={() => void flushSave()}
              onFormatStateChange={setFormatState}
            />
          )}
        </div>

        {/* 1:1 复刻视频 00:30–00:33：「Aa」展开式格式化与单条便签字体工具栏 */}
        <NoteFormatToolbar
          open={formatBarOpen}
          formatState={formatState}
          noteFont={noteFont}
          globalFontStyle={settings?.notes?.fontStyle}
          globalCustomFont={settings?.notes?.customFont}
          fontWeight={bodyWeight}
          onSelectBlock={(b) => ensureEditThen(() => richRef.current?.setBlockType(b))}
          onToggleBullet={() => ensureEditThen(() => richRef.current?.toggleBullet())}
          onToggleTodo={handleInsertTodo}
          onToggleFormat={(cmd) => ensureEditThen(() => richRef.current?.toggleFormat(cmd))}
          onOpenLink={() => ensureEditThen(() => richRef.current?.openLinkDialog())}
          onSelectFont={(f) => void handleFontPick(f)}
          onChangeFontWeight={handleWeightChange}
        />

        {/* 底栏（1:1 复刻新版视频：紧凑色点循环 + 调色板弹层 + 待办 + Aa 开关 | 垃圾桶 + ✓ Complete + Close） */}
        <footer className="hmn-editor-footer" onPointerDown={handleDragPointerDown}>
          <div className="hmn-footer-left">
            <div className="hmn-palette-wrap" ref={paletteWrapRef}>
              <button
                type="button"
                className="hmn-color-cycle-dot"
                style={{ backgroundColor: pal.bg }}
                title={t('notes.cycleColor')}
                aria-label={t('notes.cycleColor')}
                onClick={handleCycleColor}
              />
              <button
                type="button"
                className={`hmn-editor-icon-btn${paletteOpen ? ' is-active' : ''}`}
                title={t('notes.color')}
                aria-label={t('notes.color')}
                aria-expanded={paletteOpen}
                onClick={() => setPaletteOpen((v) => !v)}
              >
                <Palette size={13.5} strokeWidth={1.9} aria-hidden="true" />
              </button>

              {paletteOpen && (
                <div className="hmn-palette-popover" role="radiogroup" aria-label={t('notes.color')}>
                  {paletteChoices.map((cid) => {
                    const selected = cid === color;
                    const p = paletteOf(cid);
                    const label = isHexColor(cid) ? cid : t(`notes.colors.${cid as NotePresetColor}`);
                    return (
                      <button
                        key={cid}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        aria-label={label}
                        title={label}
                        className={`hmn-swatch${selected ? ' is-selected' : ''}`}
                        style={{ backgroundColor: p.bg }}
                        onClick={() => {
                          void handleColorPick(cid);
                          setPaletteOpen(false);
                        }}
                      />
                    );
                  })}
                  <label
                    className="hmn-swatch-add"
                    title={t('notes.pickCustomColor')}
                    aria-label={t('notes.pickCustomColor')}
                  >
                    <Plus size={10.5} strokeWidth={2.4} aria-hidden="true" />
                    <input
                      type="color"
                      value={isHexColor(color) ? color : pal.bg}
                      onChange={(e) => void handleCustomHexPick(e.target.value)}
                    />
                  </label>
                </div>
              )}
            </div>

            <button
              type="button"
              className="hmn-editor-icon-btn hmn-footer-todo-btn"
              title={t('notes.insertTodo')}
              aria-label={t('notes.insertTodo')}
              onClick={handleInsertTodo}
            >
              <ListTodo size={14} strokeWidth={1.9} aria-hidden="true" />
            </button>

            <button
              type="button"
              className={`hmn-editor-aa-btn${formatBarOpen ? ' is-active' : ''}`}
              title={t('notes.formatToolbar')}
              aria-label={t('notes.formatToolbar')}
              aria-pressed={formatBarOpen}
              onClick={() => setFormatBarOpen((v) => !v)}
            >
              Aa
            </button>
          </div>

          <div className="hmn-editor-actions">
            <button
              type="button"
              className="hmn-btn hmn-btn--icon-danger"
              title={t('notes.delete')}
              aria-label={t('notes.delete')}
              onClick={() => void handleDelete()}
            >
              <Trash2 size={13.5} strokeWidth={1.9} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="hmn-btn hmn-btn--soft"
              onClick={() => void handleMarkComplete()}
            >
              <CheckCircle2 size={13} strokeWidth={2} aria-hidden="true" />
              <span>
                {note?.status === 'archived' ? t('notes.restoreToDeck') : t('notes.markComplete')}
              </span>
            </button>
            <button
              type="button"
              className="hmn-btn hmn-btn--outline"
              onClick={() => void handleClose()}
            >
              {t('notes.close')}
            </button>
          </div>
        </footer>

        {/* 拖近吸附边缘磁吸接纳时的松手提示胶囊 */}
        <div className={`hmn-dock-hint${isDockHover ? ' is-visible' : ''}`} aria-hidden={!isDockHover}>
          <DockIcon size={14} strokeWidth={2.2} />
          <span>{t('notes.dropToDock')}</span>
        </div>

        <div
          className="hmn-resize-grip"
          onPointerDown={() => {
            void getCurrentWindow().startResizeDragging('SouthEast').catch(() => undefined);
          }}
        />
      </div>
    </div>
  );
}
