import { useNoteDraft } from '@/views/notes/useNoteDraft';
// Hold My Notes 1:1 独立浮动贴纸编辑窗（notes-editor-{id}）：
// - 顶栏：双圆点 + 标题 + 上一条/下一条圆钮（Ctrl+[ / Ctrl+]）+ 网格/Markdown 预览/置顶
// - 正文：实时富文本 + 标题（# / ## / ###）+ 可点击链接 + 圆角方框待办 + 选区深色气泡（H1 H2 H3 | B I U | 🔗）
// - 底栏：紧凑色点循环/调色板弹层 + 待办 + 「Aa」展开式格式与单条便签字体工具栏 + 垃圾桶 / ✓ Complete / Close

import '../notes/notes-fonts.css';
import '../notes/notePaper.css';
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
  ImagePlus,
  ListTodo,
  Mic,
  Palette,
  Pencil,
  Pin,
  StickyNote,
  Trash2,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent, useWindowEvent } from '@/lib/events';
import { notes } from '@/lib/ipc/workspace';
import { windowLabel } from '@/lib/platform';
import { useSettingsStore } from '@/lib/settings';
import { isAppMenuOpen } from '@/ui/nativeMenu';
import type {
  EditorMotionPayload,
  KnownAppEntry,
  NoteCollectorState,
  NoteColor,
  NoteDockEdge,
  NoteItem,
  NoteTrigger,
} from '@/lib/types';

import { NoteStickerLayer } from '../notes/NoteStickerLayer';
import { withContextApps, withSticker } from '../notes/noteStickers';
import {
  NoteRichEditor,
  type NoteRichEditorHandle,
  type RichFormatState,
} from '../notes/NoteRichEditor';
import {
  composeNoteBodyWithAudio,
  splitNoteBodyAndAudio,
  type NoteAudioItem,
} from '../notes/noteAudio';
import type { RecordedVoiceClip } from '../notes/voiceRecorder';
import {
  composeNoteBodyWithImages,
  extFromImageMime,
  isSupportedImagePath,
  splitNoteBodyAndImages,
  type NoteImageItem,
  type NoteImagePlacement,
} from '../notes/noteImages';
import { parseTodoStats, toggleTodoLine } from '../notes/noteMarkdown';
import type { CanvasObstacleBox } from '../notes/noteCanvasAvoidance';

// 按需懒加载重型附件/弹层模块，让普通文字便签冷启动免于解析 @chenglou/pretext (210KB)、marked/dompurify/budoux 与音频录制模块
const LazyNotePhotoDeck = lazy(() =>
  import('../notes/NotePhotoDeck').then((m) => ({ default: m.NotePhotoDeck })),
);
const LazyNoteVoiceDeck = lazy(() =>
  import('../notes/NoteVoiceDeck').then((m) => ({ default: m.NoteVoiceDeck })),
);
const LazyNoteVoiceRecorder = lazy(() =>
  import('../notes/NoteVoiceRecorder').then((m) => ({ default: m.NoteVoiceRecorder })),
);
const LazyNoteMarkdown = lazy(() =>
  import('../notes/NoteMarkdownView').then((m) => ({ default: m.NoteMarkdown })),
);
const LazyNoteFormatToolbar = lazy(() =>
  import('../notes/NoteFormatToolbar').then((m) => ({ default: m.NoteFormatToolbar })),
);
const LazyNoteAppearancePopover = lazy(() =>
  import('../notes/NoteAppearancePopover').then((m) => ({ default: m.NoteAppearancePopover })),
);
const LazyNoteStickerPicker = lazy(() =>
  import('../notes/NoteStickerPicker').then((m) => ({ default: m.NoteStickerPicker })),
);
const LazyNoteContextAppsSection = lazy(() =>
  import('../notes/NoteContextAppsSection').then((m) => ({ default: m.NoteContextAppsSection })),
);

type SmartFloatFn = (text: string, font: string, containerWidth: number) => number;
let cachedSmartFloatWidthPct: SmartFloatFn | null = null;
let smartFloatPromise: Promise<SmartFloatFn> | null = null;
function loadSmartFloatWidthPct(): Promise<SmartFloatFn> {
  if (cachedSmartFloatWidthPct) return Promise.resolve(cachedSmartFloatWidthPct);
  smartFloatPromise ??= import('../notes/notePretextWrap').then((m) => {
    cachedSmartFloatWidthPct = m.computeSmartFloatWidthPct;
    return m.computeSmartFloatWidthPct;
  });
  return smartFloatPromise;
}
import { playNoteReminderChime } from '../notes/noteSound';
import {
  formatCountdownDigits,
  formatOverdueElapsed,
} from '../notes/noteTriggers';
import {
  paperStyle,
  resolveNoteTypography,
} from '../notes/notePaper';
import {
  buildPaletteList,
  noteBodySizePx,
  noteBodyWeight,
  paletteOf,
  resolveNoteFont,
} from '../notes/noteTheme';
import { NoteCardModeView } from './NoteCardModeView';
import { useNoteDesktopCard } from './useNoteDesktopCard';
import { stackIdFromWindowLabel, useNoteStack } from './useNoteStack';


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
  const isStackWindow = useMemo(() => stackIdFromWindowLabel() !== null, []);
  const initialNoteId = useMemo(
    () => (isStackWindow ? '' : windowLabel().replace(/^notes-editor-/, '')),
    [isStackWindow],
  );
  const isMac = useMemo(() => navigator.userAgent.toLowerCase().includes('mac'), []);

  const [activeNoteId, setActiveNoteId] = useState<string>(initialNoteId);
  const [collectorState, setCollectorState] = useState<NoteCollectorState | null>(null);
  const [stackSlide, setStackSlide] = useState<{ dir: 1 | -1; seq: number } | null>(null);
  const [openNotes, setOpenNotes] = useState<NoteItem[]>([]);
  const [note, setNote] = useState<NoteItem | null>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [color, setColor] = useState<NoteColor>('green');
  const [noteFont, setNoteFont] = useState('');
  const [pinned, setPinned] = useState(false);
  const markdownMode = Boolean(settings?.notes?.markdownPreview);
  const [previewMode, setPreviewMode] = useState(false);
  useEffect(() => {
    if (!markdownMode) setPreviewMode(false);
  }, [markdownMode]);
  const [formatBarOpen, setFormatBarOpen] = useState(false);
  const [formatState, setFormatState] = useState<RichFormatState>(EMPTY_FMT);
  const [motion, setMotion] = useState<EditorMotionPayload | null>(null);
  const [focusPulse, setFocusPulse] = useState(false);
  const [widgetTap, setWidgetTap] = useState(false);
  const [cycleSlide, setCycleSlide] = useState<{ dir: 1 | -1; seq: number } | null>(null);
  const [triggers, setTriggers] = useState<NoteTrigger[]>([]);
  const [knownApps, setKnownApps] = useState<KnownAppEntry[]>([]);
  const [firedBanner, setFiredBanner] = useState<NoteTrigger | null>(null);
  const [tickerNow, setTickerNow] = useState(() => Date.now());
  const [dropVeil, setDropVeil] = useState<{ active: boolean; tiltX: number; tiltY: number }>({
    active: false,
    tiltX: 0,
    tiltY: 0,
  });
  const [freshImagePaths, setFreshImagePaths] = useState<Set<string>>(() => new Set());
  const [photoPlacementHint, setPhotoPlacementHint] = useState<NoteImagePlacement | null>(null);
  const [photoFreeObstacle, setPhotoFreeObstacle] = useState<CanvasObstacleBox | null>(null);
  const [voiceFreeObstacles, setVoiceFreeObstacles] = useState<CanvasObstacleBox[]>([]);
  const [voiceRecorderOpen, setVoiceRecorderOpen] = useState(false);
  const [transcribingPaths, setTranscribingPaths] = useState<Set<string>>(() => new Set());
  const [transcribeErrors, setTranscribeErrors] = useState<Record<string, string>>({});
  const [autoExpandVoicePath, setAutoExpandVoicePath] = useState<string | null>(null);

  const titleRef = useRef<HTMLInputElement>(null);
  const richRef = useRef<NoteRichEditorHandle>(null);
  const bodyWrapRef = useRef<HTMLDivElement>(null);
  const freshImgTimerRef = useRef<number | null>(null);
  const htmlDragDepthRef = useRef(0);
  const imagesRef = useRef<NoteImageItem[]>([]);
  const audiosRef = useRef<NoteAudioItem[]>([]);
  const textBodyRef = useRef('');
  const placementRef = useRef<NoteImagePlacement>('bottom');
  const pulseTimerRef = useRef<number | null>(null);
  const widgetTapTimerRef = useRef<number | null>(null);
  const autoCloseTimerRef = useRef<number | null>(null);
  const closeWatchdogRef = useRef<number | null>(null);
  const motionRef = useRef<EditorMotionPayload | null>(null);
  motionRef.current = motion;
  const knownAppsRequestedRef = useRef(false);
  const openedAtRef = useRef(performance.now());
  const hasReceivedFocusRef = useRef(false);
  const pinnedRef = useRef(false);
  const closingRef = useRef(false);
  const draggingRef = useRef(false);
  const pickingColorRef = useRef(false);
  const activeNoteIdRef = useRef(activeNoteId);
  activeNoteIdRef.current = activeNoteId;
  pinnedRef.current = pinned;
  const draftRef = useRef({
    title: '',
    body: '',
    color: 'green' as NoteColor,
    font: '',
    pinned: false,
  });

  const globalBodySize = noteBodySizePx(settings?.notes?.fontSize);
  const globalBodyWeight = noteBodyWeight(settings?.notes?.fontWeight);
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

  const loadTriggers = useCallback((noteId: string) => {
    void notes
      .listTriggers(noteId)
      .then((list) => {
        if (activeNoteIdRef.current !== noteId) return;
        setTriggers(list);
        const latestFired = list.find((item) => item.status === 'fired') ?? null;
        setFiredBanner(latestFired);
      })
      .catch(() => undefined);
  }, []);

  // 打开编辑窗时先读一次纯缓存记忆应用（0 系统调用），首次敲 `@` 时再按需快照一次运行窗口
  useEffect(() => {
    void notes
      .knownApps(false)
      .then((list) => setKnownApps(list))
      .catch(() => undefined);
  }, []);

  const handleRequestKnownApps = useCallback(() => {
    if (knownAppsRequestedRef.current) return;
    knownAppsRequestedRef.current = true;
    void notes
      .knownApps(true)
      .then((list) => setKnownApps(list))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    loadTriggers(activeNoteId);
  }, [activeNoteId, loadTriggers]);

  useEvent('notes-triggers-changed', (changedNoteId) => {
    if (changedNoteId && changedNoteId !== activeNoteIdRef.current) return;
    loadTriggers(activeNoteIdRef.current);
  });

  useEvent('notes-trigger-fired', (payload) => {
    if (payload.trigger.noteId !== activeNoteIdRef.current) return;
    setFiredBanner(payload.trigger);
    loadTriggers(activeNoteIdRef.current);
    if (payload.target === 'widget') {
      // 贴片便签常态显示在桌面时：不重复从边缘弹出，本体做一次轻柔物理「纸张轻叩」
      setWidgetTap(true);
      if (widgetTapTimerRef.current !== null) window.clearTimeout(widgetTapTimerRef.current);
      widgetTapTimerRef.current = window.setTimeout(() => {
        widgetTapTimerRef.current = null;
        setWidgetTap(false);
      }, 480);
      if (payload.playSound && (!payload.targetLabel || payload.targetLabel === windowLabel())) {
        playNoteReminderChime();
      }
    }
  });

  const handleTriggerAction = useCallback(
    (
      id: string,
      action: 'pause' | 'resume' | 'snooze' | 'complete' | 'rearm' | 'dismiss',
      deltaMs?: number,
    ) => {
      void notes
        .triggerAction(id, action, deltaMs)
        .then(() => {
          if (action === 'complete' || action === 'snooze' || action === 'rearm' || action === 'dismiss') {
            setFiredBanner((prev) => (prev?.id === id ? null : prev));
          }
          loadTriggers(activeNoteIdRef.current);
        })
        .catch(() => undefined);
    },
    [loadTriggers],
  );

  // 贴片/编辑窗顶栏极轻活字倒计时（有运行中倒计时或逾期未打勾提醒时跑 1s ticker）
  const activeHeaderCountdown = useMemo(
    () =>
      triggers.find(
        (tr) =>
          (tr.kind === 'countdown' || tr.kind === 'pomodoro') &&
          (tr.status === 'armed' || tr.status === 'snoozed') &&
          !tr.paused &&
          tr.fireAtMs !== null,
      ) ?? null,
    [triggers],
  );

  useEffect(() => {
    if (!activeHeaderCountdown && !firedBanner) return;
    setTickerNow(Date.now());
    const id = window.setInterval(() => setTickerNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeHeaderCountdown, firedBanner]);

  const hydrateFromNote = useCallback((item: NoteItem, autoFocus: boolean) => {
    setNote(item);
    setTitle(item.title);
    setBody(item.body);
    setColor(item.color);
    setNoteFont(item.font ?? '');
    setPinned(item.pinned);
    setPhotoPlacementHint(null);
    setPhotoFreeObstacle(null);
    setVoiceFreeObstacles([]);
    draftRef.current = {
      title: item.title,
      body: item.body,
      color: item.color,
      font: item.font ?? '',
      pinned: item.pinned,
    };
    setPreviewMode(false);
    if (autoFocus) {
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
    void notes.collectorStatus().then(setCollectorState).catch(() => undefined);
  }, []);

  useEvent('notes-collector-changed', (next) => {
    setCollectorState(next);
  });

  useEffect(() => {
    if (!initialNoteId) return;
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

  const myWindowLabel = useMemo(() => windowLabel(), []);

  const { schedule, flush: flushSave } = useNoteDraft(note, 'editor', (saved, text) => {
    if (activeNoteIdRef.current !== saved.id) return;
    setNote((previous) => previous && previous.revision > saved.revision ? previous : saved);
    setTitle(text.title);
    setBody(text.body);
    setColor(saved.color);
    setNoteFont(saved.font);
    setPinned(saved.pinned);
    draftRef.current = { ...text, color: saved.color, font: saved.font, pinned: saved.pinned };
  });
  const scheduleSave = useCallback(() => {
    const { title, body } = draftRef.current;
    schedule(activeNoteIdRef.current, title, body);
  }, [schedule]);

  const handleOptimisticBody = useCallback((noteId: string, nextBody: string) => {
    if (activeNoteIdRef.current !== noteId) return;
    setBody(nextBody);
    draftRef.current.body = nextBody;
    setNote((previous) =>
      previous && previous.id === noteId ? { ...previous, body: nextBody } : previous,
    );
  }, []);

  const handleDesktopNoteUpdated = useCallback((saved: NoteItem) => {
    if (activeNoteIdRef.current !== saved.id) return;
    setNote((previous) => (previous && previous.revision > saved.revision ? previous : saved));
    setTitle(saved.title);
    setBody(saved.body);
    setColor(saved.color);
    setNoteFont(saved.font ?? '');
    setPinned(saved.pinned);
    draftRef.current = {
      title: saved.title,
      body: saved.body,
      color: saved.color,
      font: saved.font ?? '',
      pinned: saved.pinned,
    };
  }, []);

  const handleAfterEnterEdit = useCallback(() => {
    if (!draftRef.current.title && !draftRef.current.body) {
      titleRef.current?.focus();
    } else {
      richRef.current?.focus(true);
    }
  }, []);

  const handleStackSelectNote = useCallback(
    (nextId: string | null, dir?: 1 | -1) => {
      if (!nextId) {
        activeNoteIdRef.current = '';
        setActiveNoteId('');
        setNote(null);
        setTitle('');
        setBody('');
        return;
      }
      if (dir) {
        setStackSlide((prev) => ({ dir, seq: (prev?.seq ?? 0) + 1 }));
      }
      void notes
        .switchEditor(nextId)
        .then((switched) => {
          activeNoteIdRef.current = switched.id;
          setActiveNoteId(switched.id);
          hydrateFromNote(switched, false);
        })
        .catch(() => {
          void notes
            .get(nextId)
            .then((item) => {
              activeNoteIdRef.current = item.id;
              setActiveNoteId(item.id);
              hydrateFromNote(item, false);
            })
            .catch(() => undefined);
        });
    },
    [hydrateFromNote],
  );

  const noteStack = useNoteStack({
    openNotes,
    flushSave,
    onSelectNote: handleStackSelectNote,
  });

  const desktopCard = useNoteDesktopCard({
    activeNoteId,
    isStack: noteStack.isStack,
    note,
    color,
    noteFont,
    bodySize: globalBodySize,
    flushSave,
    onOptimisticBody: handleOptimisticBody,
    onNoteUpdated: handleDesktopNoteUpdated,
    onAfterEnterEdit: handleAfterEnterEdit,
  });

  const typography = useMemo(
    () => resolveNoteTypography(desktopCard.effectiveAppearance, globalBodySize, globalBodyWeight),
    [desktopCard.effectiveAppearance, globalBodySize, globalBodyWeight],
  );
  const bodyFont = resolveNoteFont(
    desktopCard.effectiveFont,
    settings?.notes?.fontStyle,
    settings?.notes?.customFont,
  );
  const bodySize = typography.fontSize;
  const bodyWeight = typography.fontWeight;

  const clearAutoCloseTimer = useCallback(() => {
    if (autoCloseTimerRef.current !== null) {
      window.clearTimeout(autoCloseTimerRef.current);
      autoCloseTimerRef.current = null;
    }
  }, []);

  const syncInitialFocusFlag = useCallback(() => {
    if (document.hasFocus()) {
      hasReceivedFocusRef.current = true;
      return;
    }
    void getCurrentWindow()
      .isFocused()
      .then((focused) => {
        if (focused) hasReceivedFocusRef.current = true;
      })
      .catch(() => undefined);
  }, []);

  // 按当前窗口隔离运动阶段事件，避免多张贴纸窗之间串台
  useWindowEvent('notes-editor-motion', (payload) => {
    if (payload.targetLabel && payload.targetLabel !== myWindowLabel) return;
    if (payload.phase === 'focus-pulse') {
      closingRef.current = false;
      clearAutoCloseTimer();
      openedAtRef.current = performance.now();
      syncInitialFocusFlag();
      if (closeWatchdogRef.current !== null) {
        window.clearTimeout(closeWatchdogRef.current);
        closeWatchdogRef.current = null;
      }
      if (
        motionRef.current &&
        (motionRef.current.phase === 'morph-out' ||
          motionRef.current.phase === 'morph-prep' ||
          motionRef.current.phase === 'pop-prep')
      ) {
        setMotion(null);
      }
      setFocusPulse(true);
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
      pulseTimerRef.current = window.setTimeout(() => {
        pulseTimerRef.current = null;
        setFocusPulse(false);
      }, 240);
      return;
    }
    if (
      payload.phase === 'dragging' ||
      payload.phase === 'tear-off' ||
      payload.phase === 'dock-hover'
    ) {
      closingRef.current = false;
      clearAutoCloseTimer();
      draggingRef.current = true;
    } else if (payload.phase === 'morph-prep' || payload.phase === 'pop-prep') {
      closingRef.current = false;
      clearAutoCloseTimer();
      openedAtRef.current = performance.now();
    } else if (
      payload.phase === 'settle' ||
      payload.phase === 'dock-leave' ||
      payload.phase === 'morph-in' ||
      payload.phase === 'pop-in'
    ) {
      closingRef.current = false;
      clearAutoCloseTimer();
      if (closeWatchdogRef.current !== null) {
        window.clearTimeout(closeWatchdogRef.current);
        closeWatchdogRef.current = null;
      }
      draggingRef.current = false;
      if (payload.phase === 'morph-in' || payload.phase === 'pop-in') {
        openedAtRef.current = performance.now();
        syncInitialFocusFlag();
      }
    } else if (payload.phase === 'morph-out') {
      closingRef.current = true;
      clearAutoCloseTimer();
      // Rust 主动发起退场（如切开另一张便签或热键收起）时，趁 230ms 飞回动画同步落盘未保存草稿
      void flushSave();
    }
    setMotion(payload);
  });

  const patchEcho = useRef<string | null>(null);
  useEvent('notes-patched', ({ noteId, revision, sourceWindow }) => {
    patchEcho.current = noteId;
    if (sourceWindow === myWindowLabel || activeNoteIdRef.current !== noteId ||
      (note && note.revision >= revision)) return;
    void refreshNote(noteId);
  });
  function refreshNote(id: string) {
    return notes.get(id).then((item) => {
      if (activeNoteIdRef.current !== id) return;
      setNote((prev) => prev && prev.revision >= item.revision ? prev : item);
    }).catch(() => undefined);
  }
  useEvent('notes-changed', (payload) => {
    const patched = patchEcho.current === payload;
    patchEcho.current = null;
    if (patched) return;
    // 独立常驻纸卡不展示上一条/下一条切换，跳过无关便签变更触发的全库 notes.list() IPC
    if (!desktopCard.cardModeRef.current || noteStack.isStack) {
      loadOpenNotes();
    }
    if (typeof payload === 'string' && payload && payload !== activeNoteIdRef.current) {
      return;
    }
    void refreshNote(activeNoteIdRef.current);
  });

  const { textBody, images, placement, audios } = useMemo(() => {
    const { bodyWithoutAudio, audios: parsedAudios } = splitNoteBodyAndAudio(body);
    const { textBody: txt, images: imgs, placement: place } = splitNoteBodyAndImages(bodyWithoutAudio);
    return { textBody: txt, images: imgs, placement: place, audios: parsedAudios };
  }, [body]);
  textBodyRef.current = textBody;
  imagesRef.current = images;
  placementRef.current = placement;
  audiosRef.current = audios;

  const composeFullBody = useCallback(
    (
      nextText: string,
      nextImages: NoteImageItem[],
      nextPlacement: NoteImagePlacement,
      nextAudios: NoteAudioItem[],
    ) =>
      composeNoteBodyWithAudio(
        composeNoteBodyWithImages(nextText, nextImages, nextPlacement),
        nextAudios,
      ),
    [],
  );

  const applyBodyChange = useCallback(
    (next: string) => {
      setBody(next);
      draftRef.current.body = next;
      scheduleSave();
    },
    [scheduleSave],
  );

  const applyTextBodyChange = useCallback(
    (nextText: string) => {
      const merged = composeFullBody(
        nextText,
        imagesRef.current,
        placementRef.current,
        audiosRef.current,
      );
      applyBodyChange(merged);
    },
    [applyBodyChange, composeFullBody],
  );

  const commitImagesUpdate = useCallback(
    (nextImages: NoteImageItem[], nextPlacement: NoteImagePlacement = placementRef.current) => {
      const merged = composeFullBody(
        textBodyRef.current,
        nextImages,
        nextPlacement,
        audiosRef.current,
      );
      setBody(merged);
      draftRef.current.body = merged;
      scheduleSave();
      void flushSave();
    },
    [composeFullBody, scheduleSave, flushSave],
  );

  const commitAudiosUpdate = useCallback(
    (nextAudios: NoteAudioItem[]) => {
      const merged = composeFullBody(
        textBodyRef.current,
        imagesRef.current,
        placementRef.current,
        nextAudios,
      );
      setBody(merged);
      draftRef.current.body = merged;
      scheduleSave();
      void flushSave();
    },
    [composeFullBody, scheduleSave, flushSave],
  );

  const runTranscribe = useCallback(
    (relPath: string) => {
      const targetNoteId = activeNoteIdRef.current;
      setTranscribingPaths((prev) => {
        const next = new Set(prev);
        next.add(relPath);
        return next;
      });
      setTranscribeErrors((prev) => {
        if (!(relPath in prev)) return prev;
        const next = { ...prev };
        delete next[relPath];
        return next;
      });
      void notes
        .transcribeAudio(relPath)
        .then((res) => {
          if (activeNoteIdRef.current !== targetNoteId) return;
          const nextAudios = audiosRef.current.map((a) =>
            a.relPath === relPath ? { ...a, transcript: res.text, polished: false } : a,
          );
          commitAudiosUpdate(nextAudios);
          if (res.text.trim().length > 0) {
            setAutoExpandVoicePath(relPath);
          }
        })
        .catch((err) => {
          if (activeNoteIdRef.current !== targetNoteId) return;
          setTranscribeErrors((prev) => ({
            ...prev,
            [relPath]: err instanceof Error ? err.message : String(err),
          }));
        })
        .finally(() => {
          setTranscribingPaths((prev) => {
            if (!prev.has(relPath)) return prev;
            const next = new Set(prev);
            next.delete(relPath);
            return next;
          });
        });
    },
    [commitAudiosUpdate],
  );

  const handleCommitVoiceClip = useCallback(
    (clip: RecordedVoiceClip) => {
      setVoiceRecorderOpen(false);
      void notes
        .saveAudioBytes(clip.wavBytes, 'wav')
        .then((relPath) => {
          const item: NoteAudioItem = {
            relPath,
            durationSec: clip.durationSec,
            peaks: clip.peaks,
            transcript: '',
          };
          const nextAudios = [...audiosRef.current, item];
          commitAudiosUpdate(nextAudios);
          window.requestAnimationFrame(() => {
            const wrap = bodyWrapRef.current;
            if (wrap) wrap.scrollTo({ top: wrap.scrollHeight, behavior: 'smooth' });
          });
          if (useSettingsStore.getState().settings?.notes?.voiceAutoTranscribe !== false) {
            runTranscribe(relPath);
          }
        })
        .catch(() => undefined);
    },
    [commitAudiosUpdate, runTranscribe],
  );

  const handleDismissTranscribeError = useCallback((relPath: string) => {
    setTranscribeErrors((prev) => {
      if (!(relPath in prev)) return prev;
      const next = { ...prev };
      delete next[relPath];
      return next;
    });
  }, []);

  const handleUpdateAudio = useCallback(
    (relPath: string, patch: Partial<NoteAudioItem>) => {
      const nextAudios = audiosRef.current.map((a) =>
        a.relPath === relPath ? { ...a, ...patch } : a,
      );
      const isAttachedEditOnly =
        'noteBelow' in patch && Object.keys(patch).length === 1;
      if (isAttachedEditOnly) {
        const merged = composeFullBody(
          textBodyRef.current,
          imagesRef.current,
          placementRef.current,
          nextAudios,
        );
        applyBodyChange(merged);
      } else {
        commitAudiosUpdate(nextAudios);
      }
    },
    [applyBodyChange, commitAudiosUpdate, composeFullBody],
  );

  const handleDeleteAudio = useCallback(
    (relPath: string) => {
      const list = audiosRef.current;
      const idx = list.findIndex((a) => a.relPath === relPath);
      const removed = idx >= 0 ? list[idx] : undefined;
      const rescued = removed?.noteBelow?.trim() ?? '';
      let nextText = textBodyRef.current;
      const nextAudios = list
        .filter((a) => a.relPath !== relPath)
        .map((a) => ({ ...a }));

      // 删除语音时保留用户已写入下方的正文，归并到前一条语音下方或主正文，避免误丢文字
      if (rescued) {
        if (idx > 0 && nextAudios[idx - 1]) {
          const prevBelow = (nextAudios[idx - 1]!.noteBelow ?? '').replace(/\s+$/, '');
          nextAudios[idx - 1]!.noteBelow = prevBelow ? `${prevBelow}\n${rescued}` : rescued;
        } else {
          const base = nextText.replace(/\s+$/, '');
          nextText = base ? `${base}\n${rescued}` : rescued;
        }
      }

      const merged = composeFullBody(nextText, imagesRef.current, placementRef.current, nextAudios);
      setBody(merged);
      draftRef.current.body = merged;
      scheduleSave();
      handleDismissTranscribeError(relPath);
      void flushSave().then((ok) => {
        if (ok) void notes.deleteAudio(relPath).catch(() => undefined);
      });
    },
    [composeFullBody, scheduleSave, flushSave, handleDismissTranscribeError],
  );

  const appendLinesToBody = useCallback(
    (extra: string) => {
      const trimmed = extra.trim();
      if (!trimmed) return;
      const cur = textBodyRef.current.replace(/\s+$/, '');
      const nextText = cur ? `${cur}\n${trimmed}` : trimmed;
      const merged = composeFullBody(
        nextText,
        imagesRef.current,
        placementRef.current,
        audiosRef.current,
      );
      setBody(merged);
      draftRef.current.body = merged;
      scheduleSave();
      void flushSave();
    },
    [composeFullBody, scheduleSave, flushSave],
  );

  // 录音/试听确认期间锁定失焦自动收回，防止未固定弹窗误关丢掉录音
  useEffect(() => {
    pickingColorRef.current = voiceRecorderOpen;
  }, [voiceRecorderOpen]);

  const appendSavedImages = useCallback(
    (relPaths: string[]) => {
      const unique = relPaths.filter(
        (p) => p && !imagesRef.current.some((existing) => existing.relPath === p),
      );
      if (unique.length === 0) return;
      const baseH = imagesRef.current[0]?.heightPx;
      const nextImages: NoteImageItem[] = [
        ...imagesRef.current,
        ...unique.map((relPath) => ({ relPath, alt: '', heightPx: baseH })),
      ];
      commitImagesUpdate(nextImages, placementRef.current);
      setFreshImagePaths(new Set(unique));
      if (freshImgTimerRef.current !== null) window.clearTimeout(freshImgTimerRef.current);
      freshImgTimerRef.current = window.setTimeout(() => {
        freshImgTimerRef.current = null;
        setFreshImagePaths(new Set());
      }, 720);
      window.requestAnimationFrame(() => {
        const wrap = bodyWrapRef.current;
        if (wrap) {
          const atTop =
            placementRef.current === 'top' ||
            placementRef.current === 'right' ||
            placementRef.current === 'left';
          wrap.scrollTo({
            top: atTop ? 0 : wrap.scrollHeight,
            behavior: 'smooth',
          });
        }
      });
    },
    [commitImagesUpdate],
  );

  const handleRemoveImage = useCallback(
    (relPath: string) => {
      const nextImages = imagesRef.current.filter((img) => img.relPath !== relPath);
      commitImagesUpdate(nextImages, placementRef.current);
      void flushSave().then((ok) => {
        if (ok) void notes.deleteImage(relPath).catch(() => undefined);
      });
    },
    [commitImagesUpdate, flushSave],
  );

  const handleReorderImages = useCallback(
    (fromIdx: number, toIdx: number) => {
      const list = [...imagesRef.current];
      if (fromIdx < 0 || toIdx < 0 || fromIdx >= list.length || toIdx >= list.length || fromIdx === toIdx) {
        return;
      }
      const [moved] = list.splice(fromIdx, 1);
      if (!moved) return;
      list.splice(toIdx, 0, moved);
      commitImagesUpdate(list, placementRef.current);
    },
    [commitImagesUpdate],
  );

  const [smartFloatReady, setSmartFloatReady] = useState(() => cachedSmartFloatWidthPct !== null);
  useEffect(() => {
    if (images.length === 0 || cachedSmartFloatWidthPct) return;
    let alive = true;
    void loadSmartFloatWidthPct().then(() => {
      if (alive) setSmartFloatReady(true);
    });
    return () => {
      alive = false;
    };
  }, [images.length]);

  const smartFloatWidthPct = useMemo(
    () =>
      images.length === 0 || !smartFloatReady || !cachedSmartFloatWidthPct
        ? 46
        : cachedSmartFloatWidthPct(
            textBody,
            `${bodyWeight} ${bodySize}px ${bodyFont}`,
            Math.max(180, (bodyWrapRef.current?.clientWidth ?? 312) - 32),
          ),
    [bodyFont, bodySize, bodyWeight, images.length, smartFloatReady, textBody],
  );

  const handlePlacementChange = useCallback(
    (next: NoteImagePlacement) => {
      if (next === placementRef.current) return;
      const curImgs = imagesRef.current;
      const enteringFloat = next === 'right' || next === 'left';
      const leavingSide =
        (placementRef.current === 'right' ||
          placementRef.current === 'left' ||
          placementRef.current === 'free') &&
        !enteringFloat &&
        next !== 'free';
      let nextImgs = curImgs;
      if (enteringFloat && curImgs.length > 0) {
        const curW = curImgs[0]?.widthPct;
        const innerW = Math.max(180, (bodyWrapRef.current?.clientWidth ?? 312) - 32);
        const smartW =
          !curW || curW > 64
            ? cachedSmartFloatWidthPct
              ? cachedSmartFloatWidthPct(
                  textBodyRef.current,
                  `${bodyWeight} ${bodySize}px ${bodyFont}`,
                  innerW,
                )
              : 46
            : curW;
        nextImgs = curImgs.map((img, i) =>
          i === 0 ? { ...img, widthPct: smartW, xPct: undefined, yPx: undefined } : img,
        );
      } else if (leavingSide && curImgs.length > 0) {
        const curW = curImgs[0]?.widthPct;
        nextImgs = curImgs.map((img, i) =>
          i === 0
            ? {
                ...img,
                widthPct: curW && curW <= 68 ? undefined : curW,
                xPct: undefined,
                yPx: undefined,
              }
            : img,
        );
      }
      commitImagesUpdate(nextImgs, next);
    },
    [bodyFont, bodySize, bodyWeight, commitImagesUpdate],
  );

  const handlePhotoFreeMove = useCallback(
    (pos: { xPct: number; yPx: number; widthPct?: number; heightPx?: number }) => {
      const curImgs = imagesRef.current;
      if (curImgs.length === 0) return;
      const nextImgs = curImgs.map((img, i) =>
        i === 0
          ? {
              ...img,
              xPct: pos.xPct,
              yPx: pos.yPx,
              ...(pos.widthPct !== undefined ? { widthPct: pos.widthPct } : {}),
              ...(pos.heightPx !== undefined ? { heightPx: pos.heightPx } : {}),
            }
          : img,
      );
      commitImagesUpdate(nextImgs, 'free');
    },
    [commitImagesUpdate],
  );

  const canvasObstacles = useMemo<CanvasObstacleBox[]>(
    () => [
      ...(photoFreeObstacle ? [photoFreeObstacle] : []),
      ...voiceFreeObstacles,
    ],
    [photoFreeObstacle, voiceFreeObstacles],
  );

  const canvasMinHeight = useMemo(
    () => canvasObstacles.reduce((maxH, ob) => Math.max(maxH, ob.top + ob.height + 16), 0),
    [canvasObstacles],
  );

  const handleResizeImages = useCallback(
    (heightPx: number, widthPct?: number) => {
      const nextImages = imagesRef.current.map((img, idx) =>
        idx === 0 ? { ...img, heightPx, widthPct } : { ...img, heightPx },
      );
      commitImagesUpdate(nextImages, placementRef.current);
    },
    [commitImagesUpdate],
  );

  const handlePhotoDragActive = useCallback((active: boolean) => {
    pickingColorRef.current = active;
  }, []);

  const handlePasteImages = useCallback(
    (files: File[]) => {
      void (async () => {
        const saved: string[] = [];
        for (const f of files) {
          try {
            const buf = new Uint8Array(await f.arrayBuffer());
            if (buf.byteLength === 0) continue;
            const ext = extFromImageMime(f.type || f.name);
            const rel = await notes.saveImageBytes(buf, ext);
            saved.push(rel);
          } catch {
            // ignore individual bad image
          }
        }
        if (saved.length > 0) appendSavedImages(saved);
      })();
    },
    [appendSavedImages],
  );

  const handlePickImages = useCallback(() => {
    pickingColorRef.current = true;
    void notes
      .pickImages()
      .then((saved) => {
        if (saved.length > 0) appendSavedImages(saved);
      })
      .catch(() => undefined)
      .finally(() => {
        window.setTimeout(() => {
          pickingColorRef.current = false;
        }, 120);
      });
  }, [appendSavedImages]);

  // 监听原生 OS 文件拖拽（资源管理器/桌面直接把图片拖到便签纸上，带磁吸轻倾与落纸动画）
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    const win = getCurrentWindow();

    void win
      .onDragDropEvent((event) => {
        if (!alive) return;
        const p = event.payload;
        if (p.type === 'enter' || p.type === 'over') {
          if (p.type === 'enter' && p.paths.length > 0 && !p.paths.some(isSupportedImagePath)) {
            return;
          }
          pickingColorRef.current = true;
          const dpr = window.devicePixelRatio || 1;
          const cx = window.innerWidth / 2;
          const cy = window.innerHeight / 2;
          const lx = p.position.x / dpr;
          const ly = p.position.y / dpr;
          const nx = Math.max(-1, Math.min(1, (lx - cx) / Math.max(80, cx)));
          const ny = Math.max(-1, Math.min(1, (ly - cy) / Math.max(80, cy)));
          setDropVeil({ active: true, tiltX: nx * 6, tiltY: ny * 4 });
        } else if (p.type === 'leave') {
          setDropVeil({ active: false, tiltX: 0, tiltY: 0 });
          pickingColorRef.current = false;
        } else if (p.type === 'drop') {
          setDropVeil({ active: false, tiltX: 0, tiltY: 0 });
          const imagePaths = p.paths.filter(isSupportedImagePath);
          if (imagePaths.length > 0) {
            void notes
              .saveImageFiles(imagePaths)
              .then((saved) => {
                if (saved.length > 0) appendSavedImages(saved);
              })
              .catch(() => undefined)
              .finally(() => {
                window.setTimeout(() => {
                  pickingColorRef.current = false;
                }, 140);
              });
          } else {
            pickingColorRef.current = false;
          }
        }
      })
      .then((fn) => {
        if (alive) unlisten = fn;
        else fn();
      })
      .catch(() => undefined);

    return () => {
      alive = false;
      unlisten?.();
    };
  }, [appendSavedImages]);

  const handleToggleTodoPreview = useCallback(
    (lineIndex: number) => {
      const nextText = toggleTodoLine(textBodyRef.current, lineIndex);
      if (nextText === textBodyRef.current) return;
      const merged = composeFullBody(
        nextText,
        imagesRef.current,
        placementRef.current,
        audiosRef.current,
      );
      setBody(merged);
      draftRef.current.body = merged;
      scheduleSave();
      void flushSave();
    },
    [composeFullBody, scheduleSave, flushSave],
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
      if (!(await flushSave())) return;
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
        setVoiceRecorderOpen(false);
        setCycleSlide((prev) => ({ dir, seq: (prev?.seq ?? 0) + 1 }));
        hydrateFromNote(switched, false);
      } catch {
        // ignore
      }
    },
    [flushSave, hydrateFromNote, openNotes],
  );

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
      if (widgetTapTimerRef.current !== null) window.clearTimeout(widgetTapTimerRef.current);
      if (freshImgTimerRef.current !== null) window.clearTimeout(freshImgTimerRef.current);
      if (closeWatchdogRef.current !== null) window.clearTimeout(closeWatchdogRef.current);
    };
  }, [flushSave]);

  const handleClose = useCallback(async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    if (autoCloseTimerRef.current !== null) {
      window.clearTimeout(autoCloseTimerRef.current);
      autoCloseTimerRef.current = null;
    }
    if (closeWatchdogRef.current !== null) {
      window.clearTimeout(closeWatchdogRef.current);
    }
    closeWatchdogRef.current = window.setTimeout(() => {
      closeWatchdogRef.current = null;
      closingRef.current = false;
      setMotion((prev) => (prev?.phase === 'morph-out' ? null : prev));
    }, 1400);
    try {
      if (!(await flushSave())) return;
      // 若落盘等待期间被重新点击唤醒（focus-pulse / pop-in），中止过期的关闭请求
      if (!closingRef.current) return;
      await notes.closeEditor(activeNoteIdRef.current, true);
    } catch {
      closingRef.current = false;
      if (closeWatchdogRef.current !== null) {
        window.clearTimeout(closeWatchdogRef.current);
        closeWatchdogRef.current = null;
      }
    }
  }, [flushSave]);

  // 未点击固定（📌）的临时编辑弹窗：点击外部空白/切换到其他窗口时自动保存并平滑收回牌组；
  // 一旦固定（pinned === true）或通过撕离方式常驻桌面，则保持常态小组件显示，不会因失焦收回。
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let alive = true;
    const win = getCurrentWindow();
    const OPEN_GRACE_MS = 520;

    const scheduleAutoClose = () => {
      // 仅在窗口确实曾获得过焦点后才响应失焦自动收回：
      // 防止刚从 WS_EX_NOACTIVATE 牌组点开时，因 Windows 前台锁延迟或 WebView2 启动抖动
      // 触发虚假 blur，导致弹窗刚飞出又立刻缩回边缘。
      if (
        !hasReceivedFocusRef.current ||
        pinnedRef.current ||
        desktopCard.residentRef.current ||
        closingRef.current ||
        draggingRef.current ||
        pickingColorRef.current ||
        isAppMenuOpen()
      ) {
        return;
      }
      if (document.querySelector('dialog[open]')) return;

      // 入场形变保护期内失焦先延后到保护期结束再复核真实焦点，避免动画中途瞬时焦点抖动误关
      const elapsed = performance.now() - openedAtRef.current;
      const delay = Math.max(
        120,
        elapsed < OPEN_GRACE_MS ? Math.ceil(OPEN_GRACE_MS - elapsed) + 120 : 120,
      );

      clearAutoCloseTimer();
      autoCloseTimerRef.current = window.setTimeout(() => {
        autoCloseTimerRef.current = null;
        const phase = motionRef.current?.phase;
        if (
          !alive ||
          !hasReceivedFocusRef.current ||
          pinnedRef.current ||
          desktopCard.residentRef.current ||
          closingRef.current ||
          draggingRef.current ||
          pickingColorRef.current ||
          isAppMenuOpen() ||
          phase === 'morph-prep' ||
          phase === 'pop-prep' ||
          document.hasFocus() ||
          document.querySelector('dialog[open]')
        ) {
          return;
        }
        void win
          .isFocused()
          .then((focused) => {
            if (
              focused ||
              document.hasFocus() ||
              !alive ||
              pinnedRef.current ||
              desktopCard.residentRef.current ||
              closingRef.current ||
              draggingRef.current ||
              pickingColorRef.current
            ) {
              return;
            }
            void handleClose();
          })
          .catch(() => undefined);
      }, delay);
    };

    const onWindowFocus = () => {
      if (!alive) return;
      hasReceivedFocusRef.current = true;
      pickingColorRef.current = false;
      clearAutoCloseTimer();
    };
    window.addEventListener('focus', onWindowFocus);

    void win
      .onFocusChanged(({ payload: focused }) => {
        if (!alive) return;
        if (focused) {
          hasReceivedFocusRef.current = true;
          pickingColorRef.current = false;
          clearAutoCloseTimer();
        } else {
          scheduleAutoClose();
        }
      })
      .then((fn) => {
        if (alive) {
          unlisten = fn;
          // 若监听器挂接前窗口已完成聚焦，补齐 hasReceivedFocusRef，确保之后点外部空白照常收回；
          // 但绝不无条件安排自毁定时器，彻底杜绝弹出后自动缩回。
          syncInitialFocusFlag();
        } else {
          fn();
        }
      })
      .catch(() => undefined);

    const onPointerEnd = () => {
      draggingRef.current = false;
    };
    window.addEventListener('pointerup', onPointerEnd);
    window.addEventListener('pointercancel', onPointerEnd);

    return () => {
      alive = false;
      clearAutoCloseTimer();
      unlisten?.();
      window.removeEventListener('focus', onWindowFocus);
      window.removeEventListener('pointerup', onPointerEnd);
      window.removeEventListener('pointercancel', onPointerEnd);
    };
  }, [clearAutoCloseTimer, desktopCard.residentRef, handleClose, syncInitialFocusFlag]);

  const handleTogglePin = useCallback(async () => {
    const next = !pinned;
    pinnedRef.current = next;
    setPinned(next);
    draftRef.current.pinned = next;
    if (next && autoCloseTimerRef.current !== null) {
      window.clearTimeout(autoCloseTimerRef.current);
      autoCloseTimerRef.current = null;
    }
    try {
      const updated = await notes.update({ id: activeNoteIdRef.current, pinned: next });
      setNote((previous) => previous?.id === updated.id && previous.revision < updated.revision ? updated : previous);
    } catch {
      // ignore
    }
  }, [pinned]);

  const handleColorPick = useCallback(async (next: NoteColor) => {
    if (next.toUpperCase() !== draftRef.current.color.toUpperCase()) {
      desktopCard.triggerPeelFrom(draftRef.current.color, note?.appearance);
    }
    setColor(next);
    draftRef.current.color = next;
    try {
      const updated = await notes.update({ id: activeNoteIdRef.current, color: next });
      setNote((previous) => previous?.id === updated.id && previous.revision < updated.revision ? updated : previous);
    } catch {
      // ignore
    }
  }, [desktopCard, note?.appearance]);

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
      setNote((previous) => previous?.id === updated.id && previous.revision < updated.revision ? updated : previous);
    } catch {
      // ignore
    }
  }, []);

  const handleMarkComplete = useCallback(async () => {
    if (!(await flushSave())) return;
    const curId = activeNoteIdRef.current;
    if (!curId) return;
    const nextStatus = note?.status === 'archived' ? 'active' : 'archived';
    await notes.setStatus([curId], nextStatus);
    if (nextStatus === 'archived') {
      if (noteStack.isStack) {
        noteStack.reloadStack();
      } else {
        await notes.closeEditor(curId, true);
      }
    }
  }, [flushSave, note?.status, noteStack]);

  const handleDelete = useCallback(async () => {
    if (!(await flushSave())) return;
    await notes.remove([activeNoteIdRef.current]);
  }, [flushSave]);

  const handleDragPointerDown = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, textarea, label, [contenteditable="true"], dialog')) return;
    e.preventDefault();
    draggingRef.current = true;
    const targetId = activeNoteIdRef.current;
    if (!targetId) {
      void getCurrentWindow().startDragging().finally(() => {
        draggingRef.current = false;
      });
      return;
    }
    void notes.startEditorDrag(targetId).catch(() => {
      draggingRef.current = false;
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      // 若原生 <dialog>（如链接弹窗）正打开，不截获 Escape
      if (document.querySelector('dialog[open]')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (desktopCard.stickerEditing) {
          desktopCard.cancelStickerEdit();
        } else if (desktopCard.appearanceOpen) {
          desktopCard.cancelAppearance();
        } else if (voiceRecorderOpen) {
          setVoiceRecorderOpen(false);
        } else if (desktopCard.residentRef.current && !desktopCard.cardModeRef.current) {
          void desktopCard.returnToCardMode();
        } else if (!desktopCard.cardModeRef.current) {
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
      } else if (markdownMode && (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        void flushSave();
        setPreviewMode((v) => !v);
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'w') {
        e.preventDefault();
        void (noteStack.isStack ? noteStack.closeStack() : handleClose());
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        void handleMarkComplete();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cycleNote, desktopCard, flushSave, handleClose, handleMarkComplete, markdownMode, noteStack, voiceRecorderOpen]);

  const pal = paletteOf(desktopCard.effectiveColor);
  const paperCss = useMemo(
    () =>
      paperStyle(
        {
          color: desktopCard.effectiveColor,
          font: desktopCard.effectiveFont,
          appearance: desktopCard.effectiveAppearance,
        },
        bodySize,
      ),
    [bodySize, desktopCard.effectiveAppearance, desktopCard.effectiveColor, desktopCard.effectiveFont],
  );
  const todoStats = useMemo(() => parseTodoStats(body), [body]);
  const canCycle = openNotes.length > 1;
  const prevShortcut = isMac ? '⌘[' : 'Ctrl+[';
  const nextShortcut = isMac ? '⌘]' : 'Ctrl+]';

  const cardMotionStyle = useMemo<React.CSSProperties>(() => {
    const base = paperCss;
    if (!motion) return base;

    const easeQuint = 'cubic-bezier(0.22, 1, 0.36, 1)';
    const easeSpring = 'cubic-bezier(0.2, 0.92, 0.26, 1.03)';
    const edgeTilt = motion.edge === 'left' ? '1.35deg' : motion.edge === 'bottom' ? '-0.85deg' : '-1.35deg';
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
        ? '6px 16px 16px 6px'
        : motion.edge === 'bottom'
          ? '16px 16px 6px 6px'
          : '16px 6px 6px 16px';

    switch (motion.phase) {
      case 'morph-prep':
        return {
          ...base,
          transformOrigin: edgeOrigin,
          transform: `scale(${motion.scaleX}, ${motion.scaleY}) rotate(${edgeTilt})`,
          borderRadius: edgeRadius,
          opacity: 0.96,
          transition: 'none',
        };
      case 'morph-in':
        return {
          ...base,
          transformOrigin: edgeOrigin,
          transform: 'scale(1, 1) rotate(0deg)',
          borderRadius: '18px',
          opacity: 1,
          transition: `transform ${motion.durationMs}ms ${easeSpring}, border-radius ${motion.durationMs}ms ${easeQuint}, opacity 75ms ease-out, box-shadow 260ms ease, background-color 260ms ${easeQuint}`,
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
          transition: `transform ${motion.durationMs}ms ${easeSpring}, opacity 85ms ease-out, background-color 260ms ${easeQuint}`,
        };
      case 'tear-off':
        return {
          ...base,
          transformOrigin: 'center top',
          transform: 'scale(1.018)',
          opacity: 1,
          transition: `transform 180ms ${easeSpring}, box-shadow 170ms ease, background-color 260ms ${easeQuint}`,
        };
      case 'dragging':
        return {
          ...base,
          transformOrigin: 'center top',
          transform: `scale(1.018) rotate(${motion.tiltDeg.toFixed(2)}deg)`,
          opacity: 1,
          transition: `transform 105ms ${easeQuint}, box-shadow 150ms ease, background-color 260ms ${easeQuint}`,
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
          borderRadius: '18px',
          opacity: 1,
          transition: `transform ${motion.durationMs}ms ${easeSpring}, border-radius 160ms ease, box-shadow 180ms ease, background-color 260ms ${easeQuint}`,
        };
      case 'morph-out':
        return {
          ...base,
          transformOrigin: edgeOrigin,
          transform: `scale(${motion.scaleX}, ${motion.scaleY}) rotate(${edgeTilt})`,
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
  }, [motion, paperCss]);

  const isLifted = motion?.phase === 'dragging' || motion?.phase === 'tear-off';
  const isDockHover = motion?.phase === 'dock-hover';
  const isMorphing = motion?.phase === 'morph-prep' || motion?.phase === 'morph-out';
  const isChecklistCardActive =
    desktopCard.cardMode &&
    Boolean(note) &&
    desktopCard.contentMode === 'checklist' &&
    todoStats.total > 0;
  const isFloatingChecklistSurface =
    isChecklistCardActive &&
    !noteStack.isStack &&
    !desktopCard.appearanceOpen &&
    !desktopCard.stickerEditing;

  // 稳定传给 React.memo(NoteCardModeView) 的引用，避免每秒 ticker/无关渲染穿透到清单卡片
  const cardNote = useMemo<NoteItem | null>(
    () =>
      note
        ? {
            ...note,
            title,
            body,
            color: desktopCard.effectiveColor,
            font: desktopCard.effectiveFont,
            appearance: desktopCard.effectiveAppearance,
          }
        : null,
    [
      body,
      desktopCard.effectiveAppearance,
      desktopCard.effectiveColor,
      desktopCard.effectiveFont,
      note,
      title,
    ],
  );

  const {
    isStack: noteStackIsStack,
    stack: noteStackData,
    stepCard: noteStackStepCard,
    addNewNoteToStack: noteStackAddNewNote,
    closeStack: noteStackClose,
    toggleStackAlwaysOnTop: noteStackTogglePin,
  } = noteStack;
  const { resizePreset: desktopResizePreset } = desktopCard;

  const cardStackControls = useMemo(
    () =>
      noteStackIsStack && noteStackData
        ? {
            title: noteStackData.title,
            index: noteStackData.activeIndex,
            total: noteStackData.noteIds.length,
            slideDir: stackSlide?.dir,
            slideSeq: stackSlide?.seq,
            onStep: (dir: 1 | -1) => void noteStackStepCard(dir),
            onAddNote: () => void noteStackAddNewNote(),
            onCloseStack: () => void noteStackClose(),
          }
        : undefined,
    [
      noteStackAddNewNote,
      noteStackClose,
      noteStackData,
      noteStackIsStack,
      noteStackStepCard,
      stackSlide?.dir,
      stackSlide?.seq,
    ],
  );

  const cardCollectorControls = useMemo(
    () => ({
      isCurrent: Boolean(collectorState?.active && collectorState.noteId === activeNoteId),
      mode: collectorState?.mode,
      onStart: (mode: 'todo' | 'quote' | 'paragraph') =>
        void notes.collectorStart(activeNoteId, mode).catch(() => undefined),
      onStop: () => void notes.collectorStop().catch(() => undefined),
    }),
    [activeNoteId, collectorState?.active, collectorState?.mode, collectorState?.noteId],
  );

  const handleCardOpenAsStack = useMemo(
    () =>
      !noteStackIsStack && note
        ? () => {
            const ids = note.folderId
              ? undefined
              : [
                  note.id,
                  ...openNotes.filter((n) => n.id !== note.id).slice(0, 7).map((n) => n.id),
                ];
            void notes
              .stackCreate({
                title: note.title.trim() || t('notes.stack.defaultTitle'),
                sourceFolderId: note.folderId ?? undefined,
                noteIds: ids,
                alwaysOnTop: pinned,
              })
              .catch(() => undefined);
          }
        : undefined,
    [note, noteStackIsStack, openNotes, pinned, t],
  );

  const handleCardResizePreset = useCallback(
    (preset: 'square' | 'wide' | 'tall') => void desktopResizePreset(preset),
    [desktopResizePreset],
  );

  const handleCardTogglePin = useCallback(
    () => void (noteStackIsStack ? noteStackTogglePin() : handleTogglePin()),
    [handleTogglePin, noteStackIsStack, noteStackTogglePin],
  );

  const handleCardOpenManager = useCallback(
    () => void notes.openManager(activeNoteIdRef.current),
    [],
  );

  const handleCardDockBack = useCallback(
    () => void (noteStackIsStack ? noteStackClose() : handleClose()),
    [handleClose, noteStackClose, noteStackIsStack],
  );

  const handleCardArchive = useCallback(() => void handleMarkComplete(), [handleMarkComplete]);
  const handleCardDelete = useCallback(() => void handleDelete(), [handleDelete]);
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

  const formatBarEverOpenRef = useRef(false);
  if (formatBarOpen) formatBarEverOpenRef.current = true;
  const formatBarEverOpen = formatBarEverOpenRef.current;

  const appearanceEverOpenRef = useRef(false);
  if (desktopCard.appearanceOpen) appearanceEverOpenRef.current = true;
  const appearanceEverOpen = appearanceEverOpenRef.current;

  return (
    <div
      className={`hmn-editor-shell${noteStack.isStack ? ' is-stack-shell' : ''}`}
      onPointerDown={(e) => {
        // 点击卡片外围 24px 透明投影留白时，对未固定弹窗同样视为点击外部空白立即收回；
        // 入场形变期间卡片本身处于缩放态、壳层透明区较大，忽略保护期内的误触以免刚弹出就收回
        const phase = motionRef.current?.phase;
        const inOpenGrace =
          performance.now() - openedAtRef.current < 480 ||
          phase === 'morph-prep' ||
          phase === 'pop-prep';
        if (e.target === e.currentTarget && !pinnedRef.current && !desktopCard.residentRef.current && !inOpenGrace) {
          void handleClose();
        }
      }}
    >
      {noteStack.backingColors[1] && (
        <div
          className="hmn-stack-edge hmn-stack-edge--2"
          style={{ backgroundColor: noteStack.backingColors[1] }}
          aria-hidden="true"
        />
      )}
      {noteStack.backingColors[0] && (
        <div
          className="hmn-stack-edge hmn-stack-edge--1"
          style={{ backgroundColor: noteStack.backingColors[0] }}
          aria-hidden="true"
        />
      )}
      <div
        className={`hmn-editor-card${pinned ? ' is-widget' : ''}${isLifted ? ' is-lifted' : ''}${
          isDockHover ? ' is-dock-hover' : ''
        }${isMorphing ? ' is-morphing' : ''}${focusPulse ? ' is-focus-pulse' : ''}${
          widgetTap ? ' is-paper-tap' : ''
        }${dropVeil.active ? ' is-drop-hover' : ''}${pal.isDark ? ' is-dark-card' : ''}${
          desktopCard.effectiveAppearance?.sticker?.textHalo ? ' has-text-halo' : ''
        }${isFloatingChecklistSurface ? ' is-checklist-surface' : ''}${
          desktopCard.modeTransition?.kind === 'to-card'
            ? ' is-to-card'
            : desktopCard.modeTransition?.kind === 'to-edit'
              ? ' is-to-edit'
              : desktopCard.modeTransition?.kind === 'preset'
                ? ' is-preset-morph'
                : ''
        }`}
        style={cardMotionStyle}
        onPointerDown={() => {
          hasReceivedFocusRef.current = true;
          clearAutoCloseTimer();
        }}
        onKeyDown={() => {
          hasReceivedFocusRef.current = true;
          clearAutoCloseTimer();
        }}
        onDragEnter={(e) => {
          if (Array.from(e.dataTransfer.items ?? []).some((it) => it.kind === 'file' && it.type.startsWith('image/'))) {
            e.preventDefault();
            htmlDragDepthRef.current += 1;
            setDropVeil((prev) => ({ ...prev, active: true }));
          }
        }}
        onDragOver={(e) => {
          if (Array.from(e.dataTransfer.items ?? []).some((it) => it.kind === 'file' && it.type.startsWith('image/'))) {
            e.preventDefault();
            const rect = e.currentTarget.getBoundingClientRect();
            const nx = Math.max(-1, Math.min(1, ((e.clientX - rect.left) / rect.width - 0.5) * 2));
            const ny = Math.max(-1, Math.min(1, ((e.clientY - rect.top) / rect.height - 0.5) * 2));
            setDropVeil({ active: true, tiltX: nx * 6, tiltY: ny * 4 });
          }
        }}
        onDragLeave={() => {
          if (htmlDragDepthRef.current > 0) {
            htmlDragDepthRef.current -= 1;
            if (htmlDragDepthRef.current === 0) {
              setDropVeil({ active: false, tiltX: 0, tiltY: 0 });
            }
          }
        }}
        onDrop={(e) => {
          htmlDragDepthRef.current = 0;
          const files = Array.from(e.dataTransfer.files ?? []).filter(
            (f) => f.type.startsWith('image/') || isSupportedImagePath(f.name),
          );
          if (files.length > 0) {
            e.preventDefault();
            setDropVeil({ active: false, tiltX: 0, tiltY: 0 });
            handlePasteImages(files);
          }
        }}
      >
        {noteStack.isStack && noteStack.stack && noteStack.stack.noteIds.length === 0 ? (
          <div className="hmn-stack-empty" onPointerDown={handleDragPointerDown}>
            <h3 className="hmn-stack-empty__title">
              {noteStack.stack.title || t('notes.stack.emptyTitle')}
            </h3>
            <p className="hmn-stack-empty__desc">{t('notes.stack.emptyDesc')}</p>
            <div
              className="hmn-stack-empty__actions"
              onPointerDown={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="hmn-stack-empty__btn"
                onClick={() => void noteStack.addNewNoteToStack()}
              >
                {t('notes.stack.addNote')}
              </button>
              <button
                type="button"
                className="hmn-stack-empty__btn"
                onClick={() => void noteStack.closeStack()}
              >
                {t('notes.stack.closeStack')}
              </button>
            </div>
          </div>
        ) : desktopCard.cardMode && cardNote ? (
          <NoteCardModeView
            note={cardNote}
            fontFamily={bodyFont}
            fontSize={bodySize}
            fontWeight={bodyWeight}
            lineHeight={typography.lineHeight}
            pinned={noteStack.isStack ? Boolean(noteStack.stack?.alwaysOnTop) : pinned}
            isDarkCard={pal.isDark}
            todoStats={todoStats}
            imageCount={images.length}
            audioCount={audios.length}
            contentMode={desktopCard.contentMode}
            doneOrder={desktopCard.doneOrder}
            canUndo={desktopCard.canUndo}
            hasSticker={Boolean(desktopCard.effectiveAppearance?.sticker)}
            stackControls={cardStackControls}
            collectorControls={cardCollectorControls}
            onOpenAsStack={handleCardOpenAsStack}
            triggers={triggers}
            knownApps={knownApps}
            nowMs={isChecklistCardActive ? 0 : tickerNow}
            mutedInk={pal.mutedInk}
            enteringCard={desktopCard.modeTransition?.kind === 'to-card'}
            onDragPointerDown={handleDragPointerDown}
            onEnterEdit={desktopCard.enterEditMode}
            onOpenAppearance={desktopCard.openAppearance}
            onStartStickerEdit={desktopCard.startStickerEdit}
            onChangeContentMode={desktopCard.setContentMode}
            onChangeDoneOrder={desktopCard.setDoneOrder}
            onBatchAction={desktopCard.handleBatchAction}
            onResizePreset={handleCardResizePreset}
            onTogglePin={handleCardTogglePin}
            onOpenManager={handleCardOpenManager}
            onDockBack={handleCardDockBack}
            onArchive={handleCardArchive}
            onDelete={handleCardDelete}
            onToggleTodo={desktopCard.handleCardToggleTodo}
          />
        ) : (
        <>
        {/* 顶栏 */}
        <header className="hmn-editor-header" onPointerDown={handleDragPointerDown}>
          <div className="hmn-editor-dots">
            <button
              type="button"
              className="hmn-editor-dot hmn-editor-dot--close"
              data-tip={t('notes.close')}
              aria-label={t('notes.close')}
              onClick={() => void handleClose()}
            />
            <button
              type="button"
              className="hmn-editor-dot hmn-editor-dot--list"
              data-tip={t('notes.allNotes')}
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
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                setPreviewMode(false);
                window.requestAnimationFrame(() => richRef.current?.focus(true));
              }
            }}
          />

          <div className="hmn-editor-meta">
            {activeHeaderCountdown && activeHeaderCountdown.fireAtMs !== null && (
              <button
                type="button"
                className="hmn-editor-live-ink"
                data-tip="定位提醒"
                onClick={() => richRef.current?.scrollToTrigger(activeHeaderCountdown.id)}
              >
                {formatCountdownDigits(Math.max(0, activeHeaderCountdown.fireAtMs - tickerNow))}
              </button>
            )}
            {todoStats.total > 0 && (
              <span className="hmn-editor-todo-pill" data-tip={t('notes.todoProgress')}>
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
              data-tip={t('notes.allNotes')}
              aria-label={t('notes.allNotes')}
              onClick={() => void notes.openManager(activeNoteId)}
            >
              <Grip size={13.5} strokeWidth={1.9} aria-hidden="true" />
            </button>
            {markdownMode && (
              <button
                type="button"
                className={`hmn-editor-icon-btn${previewMode ? ' is-active' : ''}`}
                data-tip={previewMode ? t('notes.editMarkdown') : t('notes.previewMarkdown')}
                aria-label={previewMode ? t('notes.editMarkdown') : t('notes.previewMarkdown')}
                onClick={() => {
                  void flushSave();
                  setPreviewMode((v) => !v);
                }}
              >
                {previewMode ? (
                  <Pencil size={13} strokeWidth={1.9} aria-hidden="true" />
                ) : (
                  <Eye size={13.5} strokeWidth={1.9} aria-hidden="true" />
                )}
              </button>
            )}
            <button
              type="button"
              className={`hmn-editor-icon-btn${desktopCard.resident ? ' is-active' : ''}`}
              data-tip={
                desktopCard.resident
                  ? t('notes.cardMode.returnToCard')
                  : t('notes.cardMode.stickToDesktop')
              }
              aria-label={
                desktopCard.resident
                  ? t('notes.cardMode.returnToCard')
                  : t('notes.cardMode.stickToDesktop')
              }
              onClick={() =>
                void (desktopCard.resident
                  ? desktopCard.returnToCardMode()
                  : desktopCard.enterCardMode())
              }
            >
              <StickyNote size={13.5} strokeWidth={1.9} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={`hmn-editor-pin${pinned ? ' is-pinned' : ''}`}
              data-tip={pinned ? t('notes.unpin') : t('notes.pin')}
              aria-label={pinned ? t('notes.unpin') : t('notes.pin')}
              onClick={() => void handleTogglePin()}
            >
              <Pin size={13.5} strokeWidth={1.85} aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* 正文、自由画布贴影与自适应语音块共融滚动区 */}
        {(() => {
          const isFloatPhoto =
            images.length > 0 && (placement === 'right' || placement === 'left');
          return (
            <div
              ref={bodyWrapRef}
              key={cycleSlide ? `b-${cycleSlide.seq}` : 'b-init'}
              className={`hmn-editor-body-wrap${
                images.length > 0 || audios.length > 0 ? ' has-photos' : ''
              }${isFloatPhoto ? ' has-float-photo' : ''}${slideClass}`}
            >
              <div
                className="hmn-canvas-stage"
                style={canvasMinHeight > 0 ? { minHeight: canvasMinHeight } : undefined}
              >
                {photoPlacementHint === 'top' && (
                  <div className="hmn-photo-drop-slot" aria-hidden="true">
                    松手置顶图片
                  </div>
                )}

                {images.length > 0 && (
                  <Suspense fallback={null}>
                    <LazyNotePhotoDeck
                      noteId={activeNoteId}
                      images={images}
                      placement={placement}
                      defaultFloatWidthPct={smartFloatWidthPct}
                      freshPaths={freshImagePaths}
                      onRemove={handleRemoveImage}
                      onReorder={handleReorderImages}
                      onPlacementChange={handlePlacementChange}
                      onFreeMove={handlePhotoFreeMove}
                      onResize={handleResizeImages}
                      onDragActiveChange={handlePhotoDragActive}
                      onPlacementHintChange={setPhotoPlacementHint}
                      onFreeObstacleChange={setPhotoFreeObstacle}
                    />
                  </Suspense>
                )}

                {previewMode ? (
                  <Suspense fallback={null}>
                    <LazyNoteMarkdown
                      body={textBody}
                      fontFamily={bodyFont}
                      fontSize={bodySize}
                      fontWeight={bodyWeight}
                      canvasObstacles={canvasObstacles}
                      emptyPlaceholder={
                        images.length > 0 || audios.length > 0 ? '' : t('notes.bodyPlaceholder')
                      }
                      onToggleTodo={handleToggleTodoPreview}
                      onDoubleClick={() => {
                        setPreviewMode(false);
                        window.requestAnimationFrame(() => richRef.current?.focus(true));
                      }}
                    />
                  </Suspense>
                ) : (
                  <NoteRichEditor
                    ref={richRef}
                    value={textBody}
                    fontFamily={bodyFont}
                    fontSize={bodySize}
                    fontWeight={bodyWeight}
                    placeholder={
                      images.length > 0 || audios.length > 0 ? '' : t('notes.bodyPlaceholder')
                    }
                    triggers={triggers}
                    knownApps={knownApps}
                    onRequestKnownApps={handleRequestKnownApps}
                    onTriggerAction={handleTriggerAction}
                    onPasteImages={handlePasteImages}
                    canvasObstacles={canvasObstacles}
                    onChange={applyTextBodyChange}
                    onBlur={() => void flushSave()}
                    onFormatStateChange={setFormatState}
                  />
                )}

                {isFloatPhoto && <div className="hmn-float-clear" aria-hidden="true" />}

                {audios.length > 0 && (
                  <Suspense fallback={null}>
                    <LazyNoteVoiceDeck
                      audios={audios}
                      transcribingPaths={transcribingPaths}
                      transcribeErrors={transcribeErrors}
                      onDismissTranscribeError={handleDismissTranscribeError}
                      autoExpandPath={autoExpandVoicePath}
                      suspendPlayback={voiceRecorderOpen}
                      fontFamily={bodyFont}
                      fontSize={bodySize}
                      fontWeight={bodyWeight}
                      previewMode={previewMode}
                      triggers={triggers}
                      knownApps={knownApps}
                      onRequestKnownApps={handleRequestKnownApps}
                      onTriggerAction={handleTriggerAction}
                      onPasteImages={handlePasteImages}
                      onBlurAttached={() => void flushSave()}
                      onDoubleClickPreview={() => setPreviewMode(false)}
                      onUpdateAudio={handleUpdateAudio}
                      onDeleteAudio={handleDeleteAudio}
                      onRetryTranscribe={runTranscribe}
                      onInsertText={appendLinesToBody}
                      onInsertTodo={appendLinesToBody}
                      onInsertReminder={appendLinesToBody}
                      onDragActiveChange={handlePhotoDragActive}
                      onFreeObstaclesChange={setVoiceFreeObstacles}
                    />
                  </Suspense>
                )}

                {photoPlacementHint === 'bottom' && (
                  <div className="hmn-photo-drop-slot" aria-hidden="true">
                    松手置底图片
                  </div>
                )}
              </div>
            </div>
          );
        })()}

        {/* 拖拽图片悬停时的呼吸感纸面承接层（零荧光、跟随光标轻倾的拍立得剪影） */}
        <div
          className={`hmn-drop-veil${dropVeil.active ? ' is-active' : ''}`}
          style={
            {
              '--drop-tx': `${dropVeil.tiltX.toFixed(1)}px`,
              '--drop-ty': `${dropVeil.tiltY.toFixed(1)}px`,
              '--drop-rot': `${(dropVeil.tiltX * 0.55).toFixed(2)}deg`,
              backgroundColor: pal.bg,
            } as React.CSSProperties
          }
          aria-hidden={!dropVeil.active}
        >
          <div className="hmn-drop-veil__frame">
            <div className="hmn-drop-veil__cards">
              <span className="hmn-drop-veil__sheet hmn-drop-veil__sheet--back" />
              <span className="hmn-drop-veil__sheet hmn-drop-veil__sheet--front">
                <ImagePlus size={18} strokeWidth={1.8} />
              </span>
            </div>
            <span className="hmn-drop-veil__label">
              {images.length > 0 ? '松手叠入相册' : '松手贴入便签'}
            </span>
          </div>
        </div>

        {/* 贴片便签 / 编辑窗内到期纯文字轻提示条（零框感、零光效，与纸面字感一致） */}
        {firedBanner && (
          <div className="hmn-editor-due-whisper" role="status">
            <span className="hmn-editor-due-whisper__text">
              <span className="hmn-editor-due-whisper__line">
                {firedBanner.linePreview || firedBanner.rawToken}
              </span>
              <span className="hmn-editor-due-whisper__tag">
                {firedBanner.kind === 'app'
                  ? `${firedBanner.appLabel ?? ''} · 已打开`
                  : formatOverdueElapsed(
                      firedBanner.firedAtMs ?? firedBanner.fireAtMs ?? tickerNow,
                      tickerNow,
                    )}
              </span>
            </span>
            <span className="hmn-editor-due-whisper__ops">
              <button
                type="button"
                className="hmn-editor-due-whisper__btn is-primary"
                onClick={() => handleTriggerAction(firedBanner.id, 'complete')}
              >
                完成
              </button>
              <span className="hmn-editor-due-whisper__sep" aria-hidden="true">·</span>
              {firedBanner.kind === 'app' ? (
                <button
                  type="button"
                  className="hmn-editor-due-whisper__btn"
                  onClick={() => handleTriggerAction(firedBanner.id, 'rearm')}
                >
                  下次再说
                </button>
              ) : (
                <button
                  type="button"
                  className="hmn-editor-due-whisper__btn"
                  onClick={() => handleTriggerAction(firedBanner.id, 'snooze', 5 * 60 * 1000)}
                >
                  +5m
                </button>
              )}
              <span className="hmn-editor-due-whisper__sep" aria-hidden="true">·</span>
              <button
                type="button"
                className="hmn-editor-due-whisper__btn"
                onClick={() => setFiredBanner(null)}
              >
                收起
              </button>
            </span>
          </div>
        )}

        {/* 1:1 复刻参考视频的物理双胶囊录音浮层（位于底栏上方，不遮挡正文） */}
        {voiceRecorderOpen && (
          <Suspense fallback={null}>
            <LazyNoteVoiceRecorder
              autoStart
              onCommit={handleCommitVoiceClip}
              onClose={() => setVoiceRecorderOpen(false)}
            />
          </Suspense>
        )}

        {/* 1:1 复刻视频 00:30–00:33：「Aa」展开式格式化与单条便签字体工具栏 */}
        {formatBarEverOpen && (
          <Suspense fallback={null}>
            <LazyNoteFormatToolbar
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
          </Suspense>
        )}

        {/* 底栏（1:1 复刻新版视频：紧凑色点循环 + 调色板弹层 + 待办 + Aa 开关 | 垃圾桶 + ✓ Complete + Close） */}
        <footer className="hmn-editor-footer" onPointerDown={handleDragPointerDown}>
          <div className="hmn-footer-left">
            <div className="hmn-palette-wrap">
              <button
                type="button"
                className="hmn-color-cycle-dot"
                style={{ backgroundColor: pal.bg }}
                data-tip={t('notes.cycleColor')}
                data-tip-side="top"
                aria-label={t('notes.cycleColor')}
                onClick={handleCycleColor}
              />
              <button
                type="button"
                className={`hmn-editor-icon-btn${desktopCard.appearanceOpen ? ' is-active' : ''}`}
                data-tip={t('notes.appearance.title')}
                data-tip-side="top"
                aria-label={t('notes.appearance.title')}
                aria-expanded={desktopCard.appearanceOpen}
                onClick={desktopCard.openAppearance}
              >
                <Palette size={13.5} strokeWidth={1.9} aria-hidden="true" />
              </button>
            </div>

            <button
              type="button"
              className="hmn-editor-icon-btn hmn-footer-todo-btn"
              data-tip={t('notes.insertTodo')}
              data-tip-side="top"
              aria-label={t('notes.insertTodo')}
              onClick={handleInsertTodo}
            >
              <ListTodo size={14} strokeWidth={1.9} aria-hidden="true" />
            </button>

            <button
              type="button"
              className="hmn-editor-icon-btn"
              data-tip="插入图片"
              data-tip-side="top"
              aria-label="插入图片"
              onClick={handlePickImages}
            >
              <ImagePlus size={13.5} strokeWidth={1.9} aria-hidden="true" />
            </button>

            <button
              type="button"
              className={`hmn-editor-icon-btn${voiceRecorderOpen ? ' is-active' : ''}`}
              data-tip={voiceRecorderOpen ? '收起录音' : '语音记录'}
              data-tip-side="top"
              aria-label="语音记录"
              aria-pressed={voiceRecorderOpen}
              onClick={() => setVoiceRecorderOpen((v) => !v)}
            >
              <Mic size={13.5} strokeWidth={1.9} aria-hidden="true" />
            </button>

            <button
              type="button"
              className={`hmn-editor-aa-btn${formatBarOpen ? ' is-active' : ''}`}
              data-tip={t('notes.formatToolbar')}
              data-tip-side="top"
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
              data-tip={t('notes.delete')}
              data-tip-side="top"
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
        </>
        )}

        {/* 独立角落贴纸装饰层（普通态 pointer-events: none 不挡勾选；浮动清单卡片自收缩态下暂隐以免脱离纸面） */}
        {!isFloatingChecklistSurface && (
          <NoteStickerLayer
            sticker={desktopCard.effectiveAppearance?.sticker}
            editing={desktopCard.stickerEditing}
            onDraftChange={desktopCard.setStickerDraft}
            onCommitEdit={(next) => void desktopCard.commitStickerEdit(next)}
            onCancelEdit={desktopCard.cancelStickerEdit}
          />
        )}

        {/* 变成纸卡时的温润纸面落定柔光扫影（纯 transform + opacity，340ms 后自动卸载） */}
        {desktopCard.modeTransition?.kind === 'to-card' && !isFloatingChecklistSurface && (
          <div
            key={desktopCard.modeTransition.seq}
            className="hmn-card-settle-sheen"
            aria-hidden="true"
          />
        )}

        {/* 纸角掀开换肤瞬态层 */}
        {desktopCard.peelVeil && (
          <div
            key={desktopCard.peelVeil.seq}
            className="hmn-paper-peel-veil"
            style={desktopCard.peelVeil.style}
            aria-hidden="true"
          />
        )}

        {/* 统一「纸张与装饰」轻量弹出卡（实时预览，取消零写入；首次点开才加载弹层与贴纸/应用选择器） */}
        {appearanceEverOpen && (
          <Suspense fallback={null}>
            <LazyNoteAppearancePopover
              open={desktopCard.appearanceOpen}
              value={
                desktopCard.stylePreview ?? {
                  color: desktopCard.effectiveColor,
                  font: desktopCard.effectiveFont,
                  appearance: desktopCard.effectiveAppearance ?? { version: 1 },
                }
              }
              globalFontSize={globalBodySize}
              globalFontWeight={globalBodyWeight}
              paletteChoices={paletteChoices}
              onPreviewChange={desktopCard.previewAppearance}
              onApply={desktopCard.applyAppearance}
              onCancel={desktopCard.cancelAppearance}
              onSetAsDefault={desktopCard.setDefaultAppearance}
              onPickingColorChange={(picking) => {
                pickingColorRef.current = picking;
              }}
              extraSection={
                <>
                  <LazyNoteStickerPicker
                    value={
                      (desktopCard.stylePreview?.appearance ?? desktopCard.effectiveAppearance)?.sticker
                    }
                    onChange={(nextSticker) => {
                      const curDraft = desktopCard.stylePreview ?? {
                        color: desktopCard.effectiveColor,
                        font: desktopCard.effectiveFont,
                        appearance: desktopCard.effectiveAppearance ?? { version: 1 },
                      };
                      desktopCard.previewAppearance({
                        ...curDraft,
                        appearance: withSticker(curDraft.appearance, nextSticker),
                      });
                    }}
                    onStartDirectEdit={desktopCard.startStickerEdit}
                  />
                  <LazyNoteContextAppsSection
                    selectedApps={
                      (desktopCard.stylePreview?.appearance ?? desktopCard.effectiveAppearance)
                        ?.contextApps ?? []
                    }
                    knownApps={knownApps}
                    onRequestKnownApps={handleRequestKnownApps}
                    onChange={(nextApps) => {
                      const curDraft = desktopCard.stylePreview ?? {
                        color: desktopCard.effectiveColor,
                        font: desktopCard.effectiveFont,
                        appearance: desktopCard.effectiveAppearance ?? { version: 1 },
                      };
                      desktopCard.previewAppearance({
                        ...curDraft,
                        appearance: withContextApps(curDraft.appearance, nextApps),
                      });
                    }}
                  />
                </>
              }
            />
          </Suspense>
        )}

        {/* 拖近吸附边缘磁吸接纳时的松手提示胶囊 */}
        <div className={`hmn-dock-hint${isDockHover ? ' is-visible' : ''}`} aria-hidden={!isDockHover}>
          <DockIcon size={14} strokeWidth={2.2} />
          <span>{t('notes.dropToDock')}</span>
        </div>

        {!isFloatingChecklistSurface && (
          <div
            className="hmn-resize-grip"
            onPointerDown={() => {
              void getCurrentWindow().startResizeDragging('SouthEast').catch(() => undefined);
            }}
          />
        )}
      </div>
    </div>
  );
}
