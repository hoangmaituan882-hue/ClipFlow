// Hold My Notes 1:1「所有内容一个列表搞定」管理面板。
// 独立 macOS 浮窗（NotesManagerWindow）与 ClipFlow 主窗口「笔记」侧栏页共用此组件。

import '../notes/notes-fonts.css';
import './notes-manager.css';

import {
  ArrowLeft,
  ArrowRight,
  Check,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  Eye,
  ListTodo,
  Mic,
  Pencil,
  Plus,
  Search,
  StickyNote,
  Trash2,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { clipboard, notes } from '@/lib/ipc';
import { captureFlipRects, playFlipRects, useMotionStore } from '@/lib/motion';
import { useNotes } from '@/lib/queries';
import { useSettingsStore } from '@/lib/settings';
import type { NoteColor, NoteItem, NotePresetColor, NotesExportFormat } from '@/lib/types';
import { notify } from '@/ui/overlays';

import { NoteFormatToolbar } from '../notes/NoteFormatToolbar';
import { NoteMarkdown } from '../notes/NoteMarkdownView';
import { NotePhotoDeck } from '../notes/NotePhotoDeck';
import {
  NoteRichEditor,
  type NoteRichEditorHandle,
  type RichFormatState,
} from '../notes/NoteRichEditor';
import { NoteVoiceDeck } from '../notes/NoteVoiceDeck';
import { NoteVoiceRecorder } from '../notes/NoteVoiceRecorder';
import {
  composeNoteBodyWithAudio,
  splitNoteBodyAndAudio,
  type NoteAudioItem,
} from '../notes/noteAudio';
import type { RecordedVoiceClip } from '../notes/voiceRecorder';
import {
  composeNoteBodyWithImages,
  extFromImageMime,
  splitNoteBodyAndImages,
  type NoteImagePlacement,
} from '../notes/noteImages';
import { formatCompactPreview, parseTodoStats, toggleTodoLine } from '../notes/noteMarkdown';
import {
  computeSmartFloatWidthPct,
  type CanvasObstacleBox,
} from '../notes/notePretextWrap';
import {
  buildPaletteList,
  formatCreatedUpdated,
  formatEditedStamp,
  formatRelativeCompact,
  isHexColor,
  noteBodySizePx,
  noteBodyWeight,
  paletteOf,
  resolveNoteFont,
} from '../notes/noteTheme';

type StatusFilter = 'all' | 'active' | 'archived';
const FILTER_TABS: StatusFilter[] = ['all', 'active', 'archived'];

export function NotesManagerPanel({ initialSelectId }: { initialSelectId?: string | null }) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const settings = useSettingsStore((s) => s.settings);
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

  const [filter, setFilter] = useState<StatusFilter>('all');
  const [tabSlide, setTabSlide] = useState<{ dir: 1 | -1; seq: number } | null>(null);
  const [noteSlide, setNoteSlide] = useState<{ dir: 1 | -1; seq: number } | null>(null);
  const [keyword, setKeyword] = useState('');
  const [debouncedKeyword, setDebouncedKeyword] = useState('');
  useEffect(() => {
    if (!keyword.trim()) {
      setDebouncedKeyword('');
      return;
    }
    const id = window.setTimeout(() => setDebouncedKeyword(keyword), 150);
    return () => window.clearTimeout(id);
  }, [keyword]);
  const [selectedId, setSelectedId] = useState<string | null>(initialSelectId ?? null);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const markdownMode = Boolean(settings?.notes?.markdownPreview);
  const [previewMode, setPreviewMode] = useState(false);
  useEffect(() => {
    if (!markdownMode) setPreviewMode(false);
  }, [markdownMode]);
  const [formatBarOpen, setFormatBarOpen] = useState(false);
  const [formatState, setFormatState] = useState<RichFormatState>({
    blockType: 'body',
    bold: false,
    italic: false,
    underline: false,
    strike: false,
    bullet: false,
    todo: false,
    hasLink: false,
  });
  const [syncing, setSyncing] = useState(false);
  const richRef = useRef<NoteRichEditorHandle>(null);

  // 滑动标签胶囊指示器的位置与宽度（Design Engineering Tip: 胶囊滑向新 tab，列表沿同方向微幅跟滑）
  const tabsWrapRef = useRef<HTMLDivElement>(null);
  const tabBtnRefs = useRef<Record<StatusFilter, HTMLButtonElement | null>>({
    all: null,
    active: null,
    archived: null,
  });
  const [pillPos, setPillPos] = useState<{ left: number; width: number; ready: boolean; animate: boolean }>({
    left: 0,
    width: 0,
    ready: false,
    animate: false,
  });

  const measureTabPill = useCallback((animate: boolean) => {
    const btn = tabBtnRefs.current[filter];
    if (!btn) return;
    setPillPos((prev) => ({
      left: btn.offsetLeft,
      width: btn.offsetWidth,
      ready: true,
      animate: animate && prev.ready,
    }));
  }, [filter]);

  useLayoutEffect(() => {
    measureTabPill(true);
  }, [measureTabPill, i18n.language]);

  useEffect(() => {
    const el = tabsWrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => measureTabPill(false));
    ro.observe(el);
    return () => ro.disconnect();
  }, [measureTabPill]);

  const handleFilterChange = useCallback(
    (next: StatusFilter) => {
      if (next === filter) return;
      const fromIdx = FILTER_TABS.indexOf(filter);
      const toIdx = FILTER_TABS.indexOf(next);
      setTabSlide((prev) => ({ dir: toIdx > fromIdx ? 1 : -1, seq: (prev?.seq ?? 0) + 1 }));
      setFilter(next);
    },
    [filter],
  );

  const { data: list = [] } = useNotes({ status: filter, keyword: debouncedKeyword });

  // 选中的笔记（如果当前筛选里找不到就自动选第一条）
  const activeNote: NoteItem | null = useMemo(() => {
    if (selectedId) {
      const found = list.find((n) => n.id === selectedId);
      if (found) return found;
    }
    return list[0] ?? null;
  }, [list, selectedId]);

  // 编辑草稿状态 + 250ms 防抖自动写入磁盘（用 ref 消除切换条目时的陈旧闭包）
  const [draftTitle, setDraftTitle] = useState('');
  const [draftBody, setDraftBody] = useState('');
  const [mgrVoiceOpen, setMgrVoiceOpen] = useState(false);
  const [mgrTranscribing, setMgrTranscribing] = useState<Set<string>>(() => new Set());
  const [mgrTranscribeErrors, setMgrTranscribeErrors] = useState<Record<string, string>>({});
  const [mgrAutoExpandVoice, setMgrAutoExpandVoice] = useState<string | null>(null);
  const [mgrPhotoHint, setMgrPhotoHint] = useState<NoteImagePlacement | null>(null);
  const [mgrPhotoObstacle, setMgrPhotoObstacle] = useState<CanvasObstacleBox | null>(null);
  const [mgrVoiceObstacles, setMgrVoiceObstacles] = useState<CanvasObstacleBox[]>([]);
  const mgrBodyWrapRef = useRef<HTMLDivElement>(null);
  const draftIdRef = useRef<string | null>(null);
  const draftValueRef = useRef({ title: '', body: '' });
  const dirtyRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const exportWrapRef = useRef<HTMLDivElement>(null);

  const flushDraft = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (!dirtyRef.current || !draftIdRef.current) return;
    dirtyRef.current = false;
    const id = draftIdRef.current;
    const { title, body } = draftValueRef.current;
    try {
      await notes.update({ id, title, body });
    } catch (err) {
      notify.error(err);
    }
  }, []);

  useEffect(() => {
    if (activeNote?.id !== draftIdRef.current) {
      // 切换条目之前先落盘前一条
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (dirtyRef.current && draftIdRef.current) {
        dirtyRef.current = false;
        const { title, body } = draftValueRef.current;
        void notes.update({ id: draftIdRef.current, title, body });
      }
      draftIdRef.current = activeNote?.id ?? null;
      setMgrVoiceOpen(false);
      setMgrPhotoHint(null);
      setMgrPhotoObstacle(null);
      setMgrVoiceObstacles([]);
      const nextT = activeNote?.title ?? '';
      const nextB = activeNote?.body ?? '';
      draftValueRef.current = { title: nextT, body: nextB };
      setDraftTitle(nextT);
      setDraftBody(nextB);
    } else if (activeNote && !dirtyRef.current) {
      draftValueRef.current = { title: activeNote.title, body: activeNote.body };
      setDraftTitle(activeNote.title);
      setDraftBody(activeNote.body);
    }
  }, [activeNote]);

  useEffect(() => () => {
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
  }, []);

  // 点击外部关闭导出弹层
  useEffect(() => {
    if (!exportMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (exportWrapRef.current && !exportWrapRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [exportMenuOpen]);

  useEvent('notes-select', (id) => {
    setFilter('all');
    setSelectedId(id);
  });

  const scheduleDraftSave = (id: string, nextTitle: string, nextBody: string) => {
    dirtyRef.current = true;
    draftIdRef.current = id;
    draftValueRef.current = { title: nextTitle, body: nextBody };
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      dirtyRef.current = false;
      const cur = draftValueRef.current;
      void notes.update({ id, title: cur.title, body: cur.body }).catch(notify.error);
    }, 250);
  };

  const toggleCheck = (id: string) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleCreate = async () => {
    try {
      const created = await notes.create({ insertTop: true });
      setFilter('all');
      setSelectedId(created.id);
    } catch (err) {
      notify.error(err);
    }
  };

  const handleImport = async () => {
    try {
      const res = await notes.importNotes();
      const total = res.imported + res.updated;
      if (total > 0) {
        notify.success(t('notes.importSuccess', { count: total }));
        if (res.ids[0]) setSelectedId(res.ids[0]);
      }
    } catch (err) {
      notify.error(err);
    }
  };

  const targetIdsForExport = (): string[] => {
    if (checkedIds.size > 0) return Array.from(checkedIds);
    return activeNote ? [activeNote.id] : [];
  };

  const handleExport = async (format: NotesExportFormat) => {
    setExportMenuOpen(false);
    const ids = targetIdsForExport();
    if (ids.length === 0) return;
    try {
      const count = await notes.exportNotes(ids, format);
      if (count > 0) {
        notify.success(t('notes.exportSuccess', { count }));
      }
    } catch (err) {
      notify.error(err);
    }
  };

  const handleSetStatus = async (ids: string[], status: 'active' | 'archived') => {
    if (ids.length === 0) return;
    await flushDraft();
    try {
      await notes.setStatus(ids, status);
      setCheckedIds((prev) => {
        const next = new Set(prev);
        ids.forEach((id) => next.delete(id));
        return next;
      });
    } catch (err) {
      notify.error(err);
    }
  };

  const handleDelete = async (ids: string[]) => {
    if (ids.length === 0) return;
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    dirtyRef.current = false;
    try {
      await notes.remove(ids);
      setCheckedIds((prev) => {
        const next = new Set(prev);
        ids.forEach((id) => next.delete(id));
        return next;
      });
      if (selectedId && ids.includes(selectedId)) {
        setSelectedId(null);
      }
    } catch (err) {
      notify.error(err);
    }
  };

  const handleDropReorder = async (targetId: string) => {
    const sourceId = dragId;
    setDragId(null);
    setDragOverId(null);
    if (!sourceId || sourceId === targetId) return;
    const activeIds = list.filter((n) => n.status === 'active').map((n) => n.id);
    const from = activeIds.indexOf(sourceId);
    const to = activeIds.indexOf(targetId);
    if (from < 0 || to < 0) return;
    activeIds.splice(from, 1);
    activeIds.splice(to, 0, sourceId);
    try {
      await notes.reorder(activeIds);
    } catch (err) {
      notify.error(err);
    }
  };

  const handleSyncNow = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const count = await notes.syncNow();
      notify.success(t('notes.syncSuccess', { count }));
    } catch (err) {
      notify.error(err);
    } finally {
      setSyncing(false);
    }
  };

  const handleCustomHexPick = async (noteId: string, rawHex: string) => {
    if (!isHexColor(rawHex)) return;
    const hex = rawHex.toUpperCase();
    try {
      await notes.update({ id: noteId, color: hex });
      await useSettingsStore.getState().update((d) => {
        const cur = d.notes.customPalette ?? [];
        if (!cur.includes(hex)) {
          d.notes.customPalette = [...cur.slice(-5), hex];
        }
      });
    } catch (err) {
      notify.error(err);
    }
  };

  const handleInsertTodo = () => {
    if (!activeNote) return;
    if (previewMode) {
      setPreviewMode(false);
      window.requestAnimationFrame(() => richRef.current?.insertTodo());
    } else {
      richRef.current?.insertTodo();
    }
  };

  const cycleListNote = useCallback(
    (dir: 1 | -1) => {
      if (list.length <= 1 || !activeNote) return;
      const curIdx = list.findIndex((n) => n.id === activeNote.id);
      if (curIdx < 0) return;
      const next = list[(curIdx + dir + list.length) % list.length];
      if (!next || next.id === activeNote.id) return;
      setNoteSlide((prev) => ({ dir, seq: (prev?.seq ?? 0) + 1 }));
      setSelectedId(next.id);
    },
    [activeNote, list],
  );

  // 支持 Ctrl/Cmd+[ / ] 在「所有笔记」里快速循环切换便签
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        if (e.key === '[' || e.code === 'BracketLeft') {
          e.preventDefault();
          cycleListNote(-1);
        } else if (e.key === ']' || e.code === 'BracketRight') {
          e.preventDefault();
          cycleListNote(1);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cycleListNote]);

  const pal = activeNote ? paletteOf(activeNote.color) : paletteOf('blue');
  const activeTodoStats = useMemo(() => parseTodoStats(draftBody), [draftBody]);
  const canDragReorder = keyword.trim() === '' && filter !== 'archived';

  const rowMetaById = useMemo(() => {
    const map = new Map<
      string,
      {
        bar: string;
        todo: ReturnType<typeof parseTodoStats>;
        preview: string;
        timeLabel: string;
        fontFamily: string;
      }
    >();
    for (const item of list) {
      map.set(item.id, {
        bar: paletteOf(item.color).bar,
        todo: parseTodoStats(item.body),
        preview: formatCompactPreview(item.body).replace(/\s+/g, ' ').trim(),
        timeLabel: formatRelativeCompact(item.updatedAt, isZh),
        fontFamily: resolveNoteFont(
          item.font,
          settings?.notes?.fontStyle,
          settings?.notes?.customFont,
        ),
      });
    }
    return map;
  }, [list, isZh, settings?.notes?.fontStyle, settings?.notes?.customFont]);

  const { bodyWithoutAudio: mgrBodyWithoutAudio, audios: mgrAudios } = useMemo(
    () => splitNoteBodyAndAudio(draftBody),
    [draftBody],
  );
  const {
    textBody: mgrText,
    images: mgrImages,
    placement: mgrPlacement,
  } = useMemo(() => splitNoteBodyAndImages(mgrBodyWithoutAudio), [mgrBodyWithoutAudio]);
  const mgrFont = useMemo(
    () =>
      resolveNoteFont(
        activeNote?.font,
        settings?.notes?.fontStyle,
        settings?.notes?.customFont,
      ),
    [activeNote?.font, settings?.notes?.fontStyle, settings?.notes?.customFont],
  );
  const mgrSmartFloatW = useMemo(() => {
    if (mgrImages.length === 0) return 46;
    const innerW = Math.max(200, (mgrBodyWrapRef.current?.clientWidth ?? 440) - 32);
    return computeSmartFloatWidthPct(
      mgrText,
      `${bodyWeight} ${bodySize}px ${mgrFont}`,
      innerW,
    );
  }, [mgrImages.length, mgrText, bodyWeight, bodySize, mgrFont]);
  const mgrObstacles = useMemo<CanvasObstacleBox[]>(
    () => [...(mgrPhotoObstacle ? [mgrPhotoObstacle] : []), ...mgrVoiceObstacles],
    [mgrPhotoObstacle, mgrVoiceObstacles],
  );
  const mgrCanvasMinH = useMemo(
    () => mgrObstacles.reduce((m, b) => Math.max(m, b.top + b.height + 16), 0),
    [mgrObstacles],
  );

  return (
    <div className="hmn-mgr-panel">
      {/* ── 左栏：所有笔记列表 ── */}
      <aside className="hmn-mgr-left">
        <div className="hmn-mgr-head">
          <h2 className="hmn-mgr-head__title">{t('notes.allNotes')}</h2>
          <div className="hmn-mgr-head__actions">
            <button
              type="button"
              className="hmn-mgr-pill-btn"
              data-tip={t('notes.syncNow')}
              aria-label={t('notes.syncNow')}
              disabled={syncing}
              onClick={() => void handleSyncNow()}
            >
              <Cloud size={13} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className="hmn-mgr-pill-btn"
              data-tip={t('notes.newNote')}
              aria-label={t('notes.newNote')}
              onClick={() => void handleCreate()}
            >
              <Plus size={14} strokeWidth={2} />
            </button>
            <button
              type="button"
              className="hmn-mgr-pill-btn"
              onClick={() => void handleImport()}
            >
              <Upload size={13} strokeWidth={1.8} />
              {t('notes.import')}
            </button>
          </div>
        </div>

        {/* 搜索框 + 计数 */}
        <label className="hmn-mgr-search">
          <Search size={14} strokeWidth={1.8} />
          <input
            type="text"
            value={keyword}
            placeholder={t('notes.searchPlaceholder')}
            onChange={(e) => setKeyword(e.target.value)}
          />
          <span className="hmn-mgr-search__count cn-numeric">
            {t('notes.count', { count: list.length })}
          </span>
        </label>

        {/* All | Active | Archived 分段筛选（滑动胶囊指示器 + 同向微幅列表切入） */}
        <div className="hmn-mgr-filters">
          <div className="hmn-mgr-tabs" role="tablist" ref={tabsWrapRef}>
            <span
              className={`hmn-mgr-tabs__indicator${pillPos.animate ? ' is-animated' : ''}`}
              aria-hidden="true"
              style={{
                transform: `translate3d(${pillPos.left}px, 0, 0)`,
                width: pillPos.width,
                opacity: pillPos.ready ? 1 : 0,
              }}
            />
            {FILTER_TABS.map((st) => (
              <button
                key={st}
                ref={(el) => {
                  tabBtnRefs.current[st] = el;
                }}
                type="button"
                role="tab"
                aria-selected={filter === st}
                className={`hmn-mgr-tab${filter === st ? ' is-active' : ''}`}
                onClick={() => handleFilterChange(st)}
              >
                {t(`notes.filter.${st}`)}
              </button>
            ))}
          </div>
        </div>

        {/* 多选批量操作条 */}
        {checkedIds.size > 0 && (
          <div className="hmn-mgr-batch">
            <span>{t('notes.selectedCount', { count: checkedIds.size })}</span>
            <div className="hmn-mgr-batch__btns">
              {filter === 'archived' ? (
                <button
                  type="button"
                  className="hmn-mgr-pill-btn"
                  onClick={() => void handleSetStatus(Array.from(checkedIds), 'active')}
                >
                  {t('notes.restoreToDeck')}
                </button>
              ) : (
                <button
                  type="button"
                  className="hmn-mgr-pill-btn"
                  onClick={() => void handleSetStatus(Array.from(checkedIds), 'archived')}
                >
                  {t('notes.archive')}
                </button>
              )}
              <button
                type="button"
                className="hmn-mgr-pill-btn hmn-mgr-pill-btn--danger"
                onClick={() => void handleDelete(Array.from(checkedIds))}
              >
                <Trash2 size={12} />
              </button>
              <button
                type="button"
                className="hmn-mgr-pill-btn"
                onClick={() => setCheckedIds(new Set())}
              >
                {t('notes.clearSelection')}
              </button>
            </div>
          </div>
        )}

        {/* 笔记条目列表（仅切 Tab 时触发短促同向微滑，增删/归档行通过 FLIP 平滑补位） */}
        <NotesFlipList list={list} tabSlide={tabSlide}>
          {list.length === 0 ? (
            <div className="hmn-mgr-empty">
              <StickyNote size={26} strokeWidth={1.4} />
              <div>{t('notes.emptyList')}</div>
              <div className="hmn-mgr-empty__sub">{t('notes.emptyListHint')}</div>
            </div>
          ) : (
            list.map((item, rowIdx) => {
              const rowMeta = rowMetaById.get(item.id);
              const barColor = rowMeta?.bar ?? paletteOf(item.color).bar;
              const checked = checkedIds.has(item.id);
              const isSelected = activeNote?.id === item.id;
              const todo = rowMeta?.todo ?? parseTodoStats(item.body);
              const preview =
                rowMeta?.preview ?? formatCompactPreview(item.body).replace(/\s+/g, ' ').trim();
              const timeLabel = rowMeta?.timeLabel ?? formatRelativeCompact(item.updatedAt, isZh);
              const rowFontFamily =
                rowMeta?.fontFamily ??
                resolveNoteFont(
                  item.font,
                  settings?.notes?.fontStyle,
                  settings?.notes?.customFont,
                );
              const draggable = canDragReorder && item.status === 'active';

              return (
                <div
                  key={item.id}
                  data-flip-key={item.id}
                  style={{ '--list-i': Math.min(rowIdx, 8) } as React.CSSProperties}
                  className={`hmn-mgr-row${isSelected ? ' is-selected' : ''}${
                    dragOverId === item.id ? ' is-drag-over' : ''
                  }`}
                  draggable={draggable}
                  onDragStart={() => draggable && setDragId(item.id)}
                  onDragOver={(e) => {
                    if (!draggable) return;
                    e.preventDefault();
                    setDragOverId(item.id);
                  }}
                  onDragLeave={() => {
                    if (dragOverId === item.id) setDragOverId(null);
                  }}
                  onDrop={(e) => {
                    if (!draggable) return;
                    e.preventDefault();
                    void handleDropReorder(item.id);
                  }}
                  onDragEnd={() => {
                    setDragId(null);
                    setDragOverId(null);
                  }}
                  onClick={() => {
                    if (activeNote && activeNote.id !== item.id) {
                      const prevIdx = list.findIndex((n) => n.id === activeNote.id);
                      const dir: 1 | -1 = prevIdx >= 0 && rowIdx < prevIdx ? -1 : 1;
                      setNoteSlide((prev) => ({ dir, seq: (prev?.seq ?? 0) + 1 }));
                    }
                    setSelectedId(item.id);
                  }}
                  onDoubleClick={() => void notes.openEditor(item.id)}
                >
                  <button
                    type="button"
                    className={`hmn-mgr-check${checked ? ' is-checked' : ''}`}
                    aria-label={t('notes.selectNote')}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleCheck(item.id);
                    }}
                  >
                    {checked && <Check size={11} strokeWidth={3} />}
                  </button>

                  <span className="hmn-mgr-bar" style={{ backgroundColor: barColor }} />

                  <div className="hmn-mgr-row__main">
                    <div className="hmn-mgr-row__top">
                      <span className="hmn-mgr-row__title">
                        {item.title.trim() || t('notes.untitled')}
                      </span>
                      <span className="hmn-mgr-row__meta">
                        {todo.total > 0 && (
                          <span className="hmn-mgr-todo-badge">
                            {todo.done}/{todo.total}
                          </span>
                        )}
                        <span className="hmn-mgr-badge">
                          {item.status === 'active' ? t('notes.badgeActive') : t('notes.badgeArchived')}
                        </span>
                        <span className="hmn-mgr-time">
                          {timeLabel}
                        </span>
                      </span>
                    </div>
                    <div
                      className="hmn-mgr-row__preview"
                      style={{
                        fontFamily: rowFontFamily,
                        fontWeight: bodyWeight,
                      }}
                    >
                      {preview || t('notes.emptyBody')}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </NotesFlipList>
      </aside>

      {/* ── 右栏：便签大卡预览与就地编辑 ── */}
      <section className="hmn-mgr-right">
        {!activeNote ? (
          <div className="hmn-mgr-empty">
            <StickyNote size={34} strokeWidth={1.3} />
            <div>{t('notes.pickOrCreate')}</div>
            <button type="button" className="hmn-mgr-pill-btn" onClick={() => void handleCreate()}>
              <Plus size={14} />
              {t('notes.newNote')}
            </button>
          </div>
        ) : (
          <>
            <div className="hmn-mgr-detail-bar">
              <div className="hmn-mgr-status">
                <span className="hmn-mgr-status__dot" style={{ backgroundColor: pal.bar }} />
                <span>
                  {activeNote.status === 'active'
                    ? t('notes.statusInDeck')
                    : t('notes.statusArchived')}
                </span>
              </div>

              <div className="hmn-mgr-detail-actions">
                {list.length > 1 && (
                  <>
                    <button
                      type="button"
                      className="hmn-mgr-pill-btn"
                      data-tip={t('notes.prevNote')}
                      aria-label={t('notes.prevNote')}
                      onClick={() => cycleListNote(-1)}
                    >
                      <ArrowLeft size={13} strokeWidth={1.9} />
                    </button>
                    <button
                      type="button"
                      className="hmn-mgr-pill-btn"
                      data-tip={t('notes.nextNote')}
                      aria-label={t('notes.nextNote')}
                      onClick={() => cycleListNote(1)}
                    >
                      <ArrowRight size={13} strokeWidth={1.9} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="hmn-mgr-pill-btn"
                  data-tip={t('notes.openFloating')}
                  onClick={() => void notes.openEditor(activeNote.id)}
                >
                  <ExternalLink size={13} strokeWidth={1.8} />
                  {t('notes.openFloating')}
                </button>
                <button
                  type="button"
                  className="hmn-mgr-pill-btn"
                  data-tip={t('common.copy')}
                  aria-label={t('common.copy')}
                  onClick={() => {
                    const text = [draftTitle.trim(), draftBody.trim()].filter(Boolean).join('\n\n');
                    void clipboard
                      .copyText(text)
                      .then(() => notify.success(t('notes.copied')))
                      .catch(notify.error);
                  }}
                >
                  <Copy size={13} strokeWidth={1.8} />
                </button>
                <button
                  type="button"
                  className="hmn-mgr-pill-btn"
                  onClick={() =>
                    void handleSetStatus(
                      [activeNote.id],
                      activeNote.status === 'active' ? 'archived' : 'active',
                    )
                  }
                >
                  {activeNote.status === 'active'
                    ? t('notes.markComplete')
                    : t('notes.restoreToDeck')}
                </button>

                {/* 4 种格式导出下拉菜单（Markdown / 纯文本 / 单文件 / .stickies 存档） */}
                <div className="hmn-export-wrap" ref={exportWrapRef}>
                  <button
                    type="button"
                    className="hmn-mgr-pill-btn"
                    onClick={() => setExportMenuOpen((v) => !v)}
                  >
                    <Download size={13} strokeWidth={1.8} />
                    {checkedIds.size > 0
                      ? t('notes.exportSelected', { count: checkedIds.size })
                      : t('notes.export')}
                  </button>
                  {exportMenuOpen && (
                    <div className="hmn-export-menu" role="menu">
                      {(
                        [
                          ['markdown', 'notes.exportFmt.markdown', 'notes.exportFmt.markdownDesc'],
                          ['text', 'notes.exportFmt.text', 'notes.exportFmt.textDesc'],
                          ['single', 'notes.exportFmt.single', 'notes.exportFmt.singleDesc'],
                          ['stickies', 'notes.exportFmt.stickies', 'notes.exportFmt.stickiesDesc'],
                        ] as [NotesExportFormat, string, string][]
                      ).map(([fmt, titleKey, descKey]) => (
                        <button
                          key={fmt}
                          type="button"
                          role="menuitem"
                          className="hmn-export-item"
                          onClick={() => void handleExport(fmt)}
                        >
                          <span className="hmn-export-item__title">{t(titleKey)}</span>
                          <span className="hmn-export-item__desc">{t(descKey)}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  className="hmn-mgr-pill-btn hmn-mgr-pill-btn--danger"
                  onClick={() => void handleDelete([activeNote.id])}
                >
                  {t('notes.delete')}
                </button>
              </div>
            </div>

            {/* 右侧完整便签卡片（外层柔和过渡底色，内层在主动切换条目时顺滑微移） */}
            <div
              className={`hmn-mgr-card${pal.isDark ? ' is-dark-card' : ''}`}
              style={
                {
                  backgroundColor: pal.bg,
                  color: pal.ink,
                  '--hmn-paper-bg': pal.bg,
                } as React.CSSProperties
              }
            >
              <div
                key={noteSlide ? `note-${noteSlide.seq}` : 'note-init'}
                className={`hmn-mgr-card__inner${
                  noteSlide ? (noteSlide.dir > 0 ? ' is-glide-down' : ' is-glide-up') : ''
                }`}
              >
              <div className="hmn-mgr-card__head">
                <input
                  type="text"
                  className="hmn-mgr-card__title"
                  value={draftTitle}
                  placeholder={t('notes.untitled')}
                  onChange={(e) => {
                    const v = e.target.value;
                    setDraftTitle(v);
                    scheduleDraftSave(activeNote.id, v, draftBody);
                  }}
                  onBlur={() => void flushDraft()}
                />
                <div className="hmn-mgr-card__head-tools">
                  {activeTodoStats.total > 0 && (
                    <span className="hmn-mgr-card__todo-pill">
                      {activeTodoStats.done}/{activeTodoStats.total}
                    </span>
                  )}
                  <button
                    type="button"
                    className={`hmn-mgr-card__icon-btn${formatBarOpen ? ' is-active' : ''}`}
                    data-tip={t('notes.formatToolbar')}
                    aria-label={t('notes.formatToolbar')}
                    aria-pressed={formatBarOpen}
                    style={{ fontWeight: 700, fontSize: 12 }}
                    onClick={() => setFormatBarOpen((v) => !v)}
                  >
                    Aa
                  </button>
                  <button
                    type="button"
                    className="hmn-mgr-card__icon-btn"
                    data-tip={t('notes.insertTodo')}
                    aria-label={t('notes.insertTodo')}
                    onClick={handleInsertTodo}
                  >
                    <ListTodo size={14} strokeWidth={1.9} />
                  </button>
                  <button
                    type="button"
                    className={`hmn-mgr-card__icon-btn${mgrVoiceOpen ? ' is-active' : ''}`}
                    data-tip={mgrVoiceOpen ? '收起录音' : '语音记录'}
                    aria-label="语音记录"
                    aria-pressed={mgrVoiceOpen}
                    onClick={() => setMgrVoiceOpen((v) => !v)}
                  >
                    <Mic size={13.5} strokeWidth={1.9} />
                  </button>
                  {markdownMode && (
                    <button
                      type="button"
                      className={`hmn-mgr-card__icon-btn${previewMode ? ' is-active' : ''}`}
                      data-tip={previewMode ? t('notes.editMarkdown') : t('notes.previewMarkdown')}
                      aria-label={previewMode ? t('notes.editMarkdown') : t('notes.previewMarkdown')}
                      onClick={() => setPreviewMode((v) => !v)}
                    >
                      {previewMode ? <Pencil size={13.5} strokeWidth={1.9} /> : <Eye size={14} strokeWidth={1.9} />}
                    </button>
                  )}
                  <span className="hmn-mgr-card__edited">
                    {formatEditedStamp(activeNote.updatedAt, isZh)}
                  </span>
                </div>
              </div>

              {(() => {
                const composeMgr = (
                  nextTxt: string,
                  nextImgs: typeof mgrImages,
                  nextPlace: typeof mgrPlacement,
                  nextAudios: NoteAudioItem[],
                ) =>
                  composeNoteBodyWithAudio(
                    composeNoteBodyWithImages(nextTxt, nextImgs, nextPlace),
                    nextAudios,
                  );
                const applyMgrText = (nextText: string) => {
                  const merged = composeMgr(nextText, mgrImages, mgrPlacement, mgrAudios);
                  setDraftBody(merged);
                  scheduleDraftSave(activeNote.id, draftTitle, merged);
                };
                const commitMgrImages = (
                  nextImgs: typeof mgrImages,
                  nextPlace: typeof mgrPlacement = mgrPlacement,
                ) => {
                  const merged = composeMgr(mgrText, nextImgs, nextPlace, mgrAudios);
                  setDraftBody(merged);
                  scheduleDraftSave(activeNote.id, draftTitle, merged);
                };
                const commitMgrAudios = (nextAudios: NoteAudioItem[]) => {
                  const merged = composeMgr(mgrText, mgrImages, mgrPlacement, nextAudios);
                  setDraftBody(merged);
                  scheduleDraftSave(activeNote.id, draftTitle, merged);
                };
                const runMgrTranscribe = (relPath: string) => {
                  const targetId = activeNote.id;
                  setMgrTranscribing((prev) => new Set(prev).add(relPath));
                  setMgrTranscribeErrors((prev) => {
                    if (!(relPath in prev)) return prev;
                    const next = { ...prev };
                    delete next[relPath];
                    return next;
                  });
                  void notes
                    .transcribeAudio(relPath)
                    .then((res) => {
                      if (draftIdRef.current !== targetId) return;
                      const cur = splitNoteBodyAndAudio(draftValueRef.current.body);
                      const nextAudios = cur.audios.map((a) =>
                        a.relPath === relPath ? { ...a, transcript: res.text, polished: false } : a,
                      );
                      const merged = composeNoteBodyWithAudio(cur.bodyWithoutAudio, nextAudios);
                      setDraftBody(merged);
                      scheduleDraftSave(targetId, draftValueRef.current.title, merged);
                      if (res.text.trim().length > 0) setMgrAutoExpandVoice(relPath);
                    })
                    .catch((err) => {
                      if (draftIdRef.current !== targetId) return;
                      setMgrTranscribeErrors((prev) => ({
                        ...prev,
                        [relPath]: err instanceof Error ? err.message : String(err),
                      }));
                    })
                    .finally(() => {
                      setMgrTranscribing((prev) => {
                        if (!prev.has(relPath)) return prev;
                        const next = new Set(prev);
                        next.delete(relPath);
                        return next;
                      });
                    });
                };
                const handleMgrCommitVoice = (clip: RecordedVoiceClip) => {
                  setMgrVoiceOpen(false);
                  const targetId = activeNote.id;
                  void notes
                    .saveAudioBytes(clip.wavBytes, 'wav')
                    .then((relPath) => {
                      if (draftIdRef.current !== targetId) return;
                      const cur = splitNoteBodyAndAudio(draftValueRef.current.body);
                      const nextAudios: NoteAudioItem[] = [
                        ...cur.audios,
                        {
                          relPath,
                          durationSec: clip.durationSec,
                          peaks: clip.peaks,
                          transcript: '',
                        },
                      ];
                      const merged = composeNoteBodyWithAudio(cur.bodyWithoutAudio, nextAudios);
                      setDraftBody(merged);
                      scheduleDraftSave(targetId, draftValueRef.current.title, merged);
                      if (settings?.notes?.voiceAutoTranscribe !== false) {
                        runMgrTranscribe(relPath);
                      }
                    })
                    .catch((err) => notify.error(err));
                };
                const appendMgrLines = (extra: string) => {
                  const trimmed = extra.trim();
                  if (!trimmed) return;
                  const curText = mgrText.replace(/\s+$/, '');
                  applyMgrText(curText ? `${curText}\n${trimmed}` : trimmed);
                };
                const handleMgrPasteImages = (files: File[]) => {
                  void (async () => {
                    const saved: string[] = [];
                    for (const f of files) {
                      try {
                        const buf = new Uint8Array(await f.arrayBuffer());
                        if (buf.byteLength === 0) continue;
                        const rel = await notes.saveImageBytes(buf, extFromImageMime(f.type || f.name));
                        saved.push(rel);
                      } catch {
                        // ignore
                      }
                    }
                    if (saved.length > 0) {
                      commitMgrImages([
                        ...mgrImages,
                        ...saved.map((relPath) => ({ relPath, alt: '' })),
                      ]);
                    }
                  })();
                };
                const handleMgrRemoveImage = (relPath: string) => {
                  commitMgrImages(mgrImages.filter((i) => i.relPath !== relPath));
                  void notes.deleteImage(relPath).catch(() => undefined);
                };
                const handleMgrReorder = (fromIdx: number, toIdx: number) => {
                  const list = [...mgrImages];
                  const [moved] = list.splice(fromIdx, 1);
                  if (!moved) return;
                  list.splice(toIdx, 0, moved);
                  commitMgrImages(list);
                };
                const handleMgrResize = (heightPx: number, widthPct?: number) => {
                  commitMgrImages(
                    mgrImages.map((img, idx) =>
                      idx === 0 ? { ...img, heightPx, widthPct } : { ...img, heightPx },
                    ),
                  );
                };

                const handleMgrPlacementChange = (nextPlace: NoteImagePlacement) => {
                  if (nextPlace === mgrPlacement) return;
                  const enteringFloat = nextPlace === 'right' || nextPlace === 'left';
                  const leavingSide =
                    (mgrPlacement === 'right' ||
                      mgrPlacement === 'left' ||
                      mgrPlacement === 'free') &&
                    !enteringFloat &&
                    nextPlace !== 'free';
                  let nextImgs = mgrImages;
                  if (enteringFloat && mgrImages.length > 0) {
                    const curW = mgrImages[0]?.widthPct;
                    const smartW = !curW || curW > 64 ? mgrSmartFloatW : curW;
                    nextImgs = mgrImages.map((img, i) =>
                      i === 0 ? { ...img, widthPct: smartW, xPct: undefined, yPx: undefined } : img,
                    );
                  } else if (leavingSide && mgrImages.length > 0) {
                    const curW = mgrImages[0]?.widthPct;
                    nextImgs = mgrImages.map((img, i) =>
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
                  commitMgrImages(nextImgs, nextPlace);
                };

                const handleMgrPhotoFreeMove = (pos: {
                  xPct: number;
                  yPx: number;
                  widthPct?: number;
                  heightPx?: number;
                }) => {
                  if (mgrImages.length === 0) return;
                  const nextImgs = mgrImages.map((img, i) =>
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
                  commitMgrImages(nextImgs, 'free');
                };

                const isMgrFloat =
                  mgrImages.length > 0 && (mgrPlacement === 'right' || mgrPlacement === 'left');

                return (
                  <div
                    ref={mgrBodyWrapRef}
                    className={`hmn-mgr-card__md-wrap${
                      mgrImages.length > 0 || mgrAudios.length > 0 ? ' has-photos' : ''
                    }${isMgrFloat ? ' has-float-photo' : ''}`}
                  >
                    <div
                      className="hmn-canvas-stage"
                      style={mgrCanvasMinH > 0 ? { minHeight: mgrCanvasMinH } : undefined}
                    >
                      {mgrPhotoHint === 'top' && (
                        <div className="hmn-mgr-photo-drop-slot" aria-hidden="true">
                          松手置顶图片
                        </div>
                      )}
                      {mgrImages.length > 0 && (
                        <NotePhotoDeck
                          noteId={activeNote.id}
                          images={mgrImages}
                          placement={mgrPlacement}
                          defaultFloatWidthPct={mgrSmartFloatW}
                          onRemove={handleMgrRemoveImage}
                          onReorder={handleMgrReorder}
                          onPlacementChange={handleMgrPlacementChange}
                          onFreeMove={handleMgrPhotoFreeMove}
                          onResize={handleMgrResize}
                          onPlacementHintChange={setMgrPhotoHint}
                          onFreeObstacleChange={setMgrPhotoObstacle}
                        />
                      )}
                      {previewMode ? (
                        <NoteMarkdown
                          body={mgrText}
                          fontFamily={mgrFont}
                          fontSize={bodySize}
                          fontWeight={bodyWeight}
                          canvasObstacles={mgrObstacles}
                          emptyPlaceholder={
                            mgrImages.length > 0 || mgrAudios.length > 0
                              ? ''
                              : t('notes.bodyPlaceholder')
                          }
                          onToggleTodo={(lineIdx) => {
                            const nextText = toggleTodoLine(mgrText, lineIdx);
                            if (nextText !== mgrText) applyMgrText(nextText);
                          }}
                          onDoubleClick={() => {
                            setPreviewMode(false);
                            window.requestAnimationFrame(() => richRef.current?.focus(true));
                          }}
                        />
                      ) : (
                        <NoteRichEditor
                          ref={richRef}
                          value={mgrText}
                          fontFamily={mgrFont}
                          fontSize={bodySize}
                          fontWeight={bodyWeight}
                          placeholder={
                            mgrImages.length > 0 || mgrAudios.length > 0
                              ? ''
                              : t('notes.bodyPlaceholder')
                          }
                          onPasteImages={handleMgrPasteImages}
                          canvasObstacles={mgrObstacles}
                          onChange={applyMgrText}
                          onBlur={() => void flushDraft()}
                          onFormatStateChange={setFormatState}
                        />
                      )}
                      {isMgrFloat && <div className="hmn-float-clear" aria-hidden="true" />}
                      {mgrAudios.length > 0 && (
                        <NoteVoiceDeck
                          audios={mgrAudios}
                          transcribingPaths={mgrTranscribing}
                          transcribeErrors={mgrTranscribeErrors}
                          onDismissTranscribeError={(relPath) =>
                            setMgrTranscribeErrors((prev) => {
                              if (!(relPath in prev)) return prev;
                              const next = { ...prev };
                              delete next[relPath];
                              return next;
                            })
                          }
                          autoExpandPath={mgrAutoExpandVoice}
                          suspendPlayback={mgrVoiceOpen}
                          fontFamily={mgrFont}
                          fontSize={bodySize}
                          fontWeight={bodyWeight}
                          previewMode={previewMode}
                          onPasteImages={handleMgrPasteImages}
                          onBlurAttached={() => void flushDraft()}
                          onDoubleClickPreview={() => setPreviewMode(false)}
                          onUpdateAudio={(relPath, patch) =>
                            commitMgrAudios(
                              mgrAudios.map((a) => (a.relPath === relPath ? { ...a, ...patch } : a)),
                            )
                          }
                          onDeleteAudio={(relPath) => {
                            const idx = mgrAudios.findIndex((a) => a.relPath === relPath);
                            const rescued = idx >= 0 ? (mgrAudios[idx]?.noteBelow?.trim() ?? '') : '';
                            let nextTxt = mgrText;
                            const nextAudios = mgrAudios
                              .filter((a) => a.relPath !== relPath)
                              .map((a) => ({ ...a }));
                            if (rescued) {
                              if (idx > 0 && nextAudios[idx - 1]) {
                                const prevB = (nextAudios[idx - 1]!.noteBelow ?? '').replace(/\s+$/, '');
                                nextAudios[idx - 1]!.noteBelow = prevB ? `${prevB}\n${rescued}` : rescued;
                              } else {
                                const base = nextTxt.replace(/\s+$/, '');
                                nextTxt = base ? `${base}\n${rescued}` : rescued;
                              }
                            }
                            const merged = composeMgr(nextTxt, mgrImages, mgrPlacement, nextAudios);
                            setDraftBody(merged);
                            scheduleDraftSave(activeNote.id, draftTitle, merged);
                            setMgrTranscribeErrors((prev) => {
                              if (!(relPath in prev)) return prev;
                              const next = { ...prev };
                              delete next[relPath];
                              return next;
                            });
                            void notes.deleteAudio(relPath).catch(() => undefined);
                          }}
                          onRetryTranscribe={runMgrTranscribe}
                          onInsertText={appendMgrLines}
                          onInsertTodo={appendMgrLines}
                          onInsertReminder={appendMgrLines}
                          onFreeObstaclesChange={setMgrVoiceObstacles}
                        />
                      )}
                      {mgrVoiceOpen && (
                        <NoteVoiceRecorder
                          autoStart
                          onCommit={handleMgrCommitVoice}
                          onClose={() => setMgrVoiceOpen(false)}
                        />
                      )}
                      {mgrPhotoHint === 'bottom' && (
                        <div className="hmn-mgr-photo-drop-slot" aria-hidden="true">
                          松手置底图片
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}

              <NoteFormatToolbar
                open={formatBarOpen}
                formatState={formatState}
                noteFont={activeNote.font ?? ''}
                globalFontStyle={settings?.notes?.fontStyle}
                globalCustomFont={settings?.notes?.customFont}
                fontWeight={bodyWeight}
                onSelectBlock={(b) => {
                  if (previewMode) {
                    setPreviewMode(false);
                    window.requestAnimationFrame(() => richRef.current?.setBlockType(b));
                  } else {
                    richRef.current?.setBlockType(b);
                  }
                }}
                onToggleBullet={() => {
                  if (previewMode) {
                    setPreviewMode(false);
                    window.requestAnimationFrame(() => richRef.current?.toggleBullet());
                  } else {
                    richRef.current?.toggleBullet();
                  }
                }}
                onToggleTodo={handleInsertTodo}
                onToggleFormat={(cmd) => {
                  if (previewMode) {
                    setPreviewMode(false);
                    window.requestAnimationFrame(() => richRef.current?.toggleFormat(cmd));
                  } else {
                    richRef.current?.toggleFormat(cmd);
                  }
                }}
                onOpenLink={() => {
                  if (previewMode) {
                    setPreviewMode(false);
                    window.requestAnimationFrame(() => richRef.current?.openLinkDialog());
                  } else {
                    richRef.current?.openLinkDialog();
                  }
                }}
                onSelectFont={(f) => {
                  void notes.update({ id: activeNote.id, font: f }).catch(notify.error);
                }}
                onChangeFontWeight={handleWeightChange}
              />

              <div className="hmn-mgr-card__foot">
                <span className="hmn-mgr-card__stamp">
                  {formatCreatedUpdated(activeNote.createdAt, activeNote.updatedAt, isZh)}
                </span>
                <div className="hmn-mgr-card__swatches">
                  {paletteChoices.map((cid: NoteColor) => {
                    const p = paletteOf(cid);
                    const label = isHexColor(cid) ? cid : t(`notes.colors.${cid as NotePresetColor}`);
                    return (
                      <button
                        key={cid}
                        type="button"
                        className={`hmn-mgr-swatch${activeNote.color === cid ? ' is-selected' : ''}`}
                        style={{ backgroundColor: p.bg }}
                        data-tip={label}
                        data-tip-side="top"
                        aria-label={label}
                        onClick={() =>
                          void notes.update({ id: activeNote.id, color: cid }).catch(notify.error)
                        }
                      />
                    );
                  })}
                  <label
                    className="hmn-mgr-swatch-add"
                    data-tip={t('notes.pickCustomColor')}
                    data-tip-side="top"
                    aria-label={t('notes.pickCustomColor')}
                  >
                    <Plus size={10} strokeWidth={2.4} />
                    <input
                      type="color"
                      value={isHexColor(activeNote.color) ? activeNote.color : pal.bg}
                      onChange={(e) => void handleCustomHexPick(activeNote.id, e.target.value)}
                    />
                  </label>
                </div>
              </div>
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}

function NotesFlipList({
  list,
  tabSlide,
  children,
}: {
  list: NoteItem[];
  tabSlide: { dir: 1 | -1; seq: number } | null;
  children: ReactNode;
}) {
  const innerRef = useRef<HTMLDivElement>(null);
  const prevRectsRef = useRef<Map<string, DOMRect>>(new Map());
  const listSig = list.map((n) => n.id).join(',');
  const prevTabSeqRef = useRef(tabSlide?.seq ?? 0);

  useLayoutEffect(() => {
    const el = innerRef.current;
    const tabChanged = (tabSlide?.seq ?? 0) !== prevTabSeqRef.current;
    prevTabSeqRef.current = tabSlide?.seq ?? 0;
    if (!tabChanged && prevRectsRef.current.size > 0 && el) {
      const { config, playbackRate } = useMotionStore.getState();
      playFlipRects(el, prevRectsRef.current, {
        duration: Math.round((config.listDuration * config.listSpeed) / playbackRate),
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      });
    }
    prevRectsRef.current = captureFlipRects(el);
  }, [listSig, tabSlide?.seq]);

  return (
    <div className="hmn-mgr-list">
      <div
        ref={innerRef}
        key={tabSlide ? `tab-${tabSlide.seq}` : 'tab-init'}
        className={`hmn-mgr-list-inner${
          tabSlide ? (tabSlide.dir > 0 ? ' is-slide-next' : ' is-slide-prev') : ''
        }`}
      >
        {children}
      </div>
    </div>
  );
}
