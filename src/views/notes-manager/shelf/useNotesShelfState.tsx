// 书架画布模式共享状态与 Context：
// 同时驱动「主窗口形态切换侧边栏 + 右侧画布」与「独立所有笔记窗口」，保证历史栈、搜索、拖拽、多选 100% 同步。

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { notes as notesApi } from '@/lib/ipc/workspace';
import { useNoteFolders, useNotes } from '@/lib/queries';
import type { NoteFolder, NoteFolderColor, NoteItem } from '@/lib/types';
import { notify } from '@/ui/host';
import { setNoteTodo } from '@/views/notes/noteTodoActions';

import { formatTodaysNoteTitle, isDailyNoteForToday, swatchOfFolder } from './folderTheme';

export type ShelfRoute =
  | { kind: 'home' }
  | { kind: 'folder'; folderId: string }
  | { kind: 'note'; noteId: string; fromFolderId?: string | null }
  | { kind: 'blank-tab'; tabId: string };

export interface ShelfTab {
  tabId: string;
  /** `null` 表示空白新标签页（视频 3 00:16 的优雅空态） */
  noteId: string | null;
}

export interface PeekNoteState {
  noteId: string;
  x: number;
  y: number;
}

export type SidebarDensity = 'compact' | 'notes';
export type SidebarSort = 'date' | 'name';
export type NotesSpace = 'active' | 'archived';

export interface StackedDragState {
  active: boolean;
  noteIds: string[];
  titles: string[];
  x: number;
  y: number;
  startX: number;
  startY: number;
  hoverFolderId: string | null; // '__unfiled__' 表示移出笔记本
  hoverFolderName: string | null;
}

export interface FolderModalState {
  open: boolean;
  mode: 'create' | 'edit';
  folder: NoteFolder | null;
}

export interface NotesShelfController {
  allNotes: NoteItem[];
  activeNotes: NoteItem[];
  archivedNotes: NoteItem[];
  visibleSpaceNotes: NoteItem[];
  folders: NoteFolder[];
  folderMap: Map<string, NoteFolder>;
  notesByFolder: Map<string, NoteItem[]>;
  unfiledNotes: NoteItem[];
  isLoading: boolean;

  route: ShelfRoute;
  canGoBack: boolean;
  canGoForward: boolean;
  goBack: () => void;
  goForward: () => void;
  openHome: (keepPeekFolderId?: string | null) => void;
  openFolder: (folderId: string) => void;
  openNote: (noteId: string, fromFolderId?: string | null) => void;

  /** 书架原位展开偷看的笔记本 ID（Stage 2 Inline Shelf Peek） */
  peekFolderId: string | null;
  setPeekFolderId: (id: string | null) => void;

  /** 视频 3 按需顶栏标签页 + 撕出变桌面贴片 */
  tabs: ShelfTab[];
  activeTabId: string | null;
  openNoteInTab: (noteId: string) => void;
  openNewBlankTab: () => void;
  activateTab: (tabId: string) => void;
  closeTab: (tabId: string) => void;
  reorderTabs: (fromIdx: number, toIdx: number) => void;
  tearOffTabToDesktop: (tabId: string) => Promise<void>;

  /** 视频 3 轻量毛玻璃预览浮窗（Peek Popover） */
  peekNote: PeekNoteState | null;
  openPeekNote: (noteId: string, anchor: { x: number; y: number }) => void;
  closePeekNote: () => void;

  /** 正文是否向下滚动（驱动 macOS 顶栏极细发丝线淡入） */
  canvasScrolled: boolean;
  setCanvasScrolled: (v: boolean) => void;

  /** 首页实时搜索关键词 */
  searchQuery: string;
  setSearchQuery: (q: string) => void;

  /** 左侧毛玻璃侧栏状态 */
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
  sidebarWidth: number;
  setSidebarWidth: (w: number) => void;
  sidebarDensity: SidebarDensity;
  setSidebarDensity: (d: SidebarDensity) => void;
  sidebarSort: SidebarSort;
  setSidebarSort: (s: SidebarSort) => void;
  groupByDate: boolean;
  setGroupByDate: (v: boolean) => void;
  space: NotesSpace;
  setSpace: (s: NotesSpace) => void;

  /** 侧栏多选集合（支持 Shift 连续块选中 & Ctrl/Cmd 隔行药丸选中） */
  selectedIds: Set<string>;
  recentlyMovedIds: Set<string>;
  lastClickedId: string | null;
  setSelectedIds: (next: Set<string>) => void;
  clearSelection: () => void;
  handleSidebarNoteSelect: (
    noteId: string,
    orderedIds: string[],
    opts: { shift: boolean; meta: boolean },
  ) => void;

  /** 物理叠牌拖拽（侧栏多选拖起 & 首页卡片拖到笔记本封面） */
  dragState: StackedDragState | null;
  beginStackedDrag: (
    noteIds: string[],
    startX: number,
    startY: number,
  ) => void;

  /** 首次进入便签书架时的 Liquid-Glass 欢迎引导（支持命令面板/侧栏随时重播） */
  onboardingOpen: boolean;
  completeOnboarding: () => void;
  replayOnboarding: () => void;

  /** 命令面板（Ctrl+K / Ctrl+O） */
  commandOpen: boolean;
  setCommandOpen: (open: boolean | ((prev: boolean) => boolean)) => void;

  /** 笔记本新建/编辑弹窗 */
  folderModal: FolderModalState;
  openCreateFolderModal: () => void;
  openEditFolderModal: (folder: NoteFolder) => void;
  closeFolderModal: () => void;

  /** 业务动作 */
  createNote: (opts?: { folderId?: string | null; title?: string; body?: string }) => Promise<NoteItem | null>;
  openTodaysNote: () => Promise<void>;
  createStarterFolders: () => Promise<void>;
  saveFolderModal: (name: string, color: NoteFolderColor) => Promise<void>;
  deleteFolder: (folder: NoteFolder) => Promise<void>;
  reorderFolders: (orderedIds: string[]) => Promise<void>;
  moveNotesToFolder: (ids: string[], folderId: string | null) => Promise<void>;
  toggleCardTodo: (note: NoteItem, lineIndex: number, inlineIndex?: number) => Promise<void>;
  archiveNotes: (ids: string[], archived: boolean) => Promise<void>;
  deleteNotes: (ids: string[]) => Promise<void>;
  popOutToDesktop: (noteId: string) => Promise<void>;
  importNotes: () => Promise<void>;
  exportAllNotes: () => Promise<void>;
  syncNow: () => Promise<void>;
}

const NotesShelfContext = createContext<NotesShelfController | null>(null);

export function useNotesShelf(): NotesShelfController {
  const ctx = useContext(NotesShelfContext);
  if (!ctx) throw new Error('useNotesShelf must be used within NotesShelfProvider');
  return ctx;
}

const ONBOARDING_STORAGE_KEY = 'clipflow-notes-onboarding-v1';

function readOnboardingPending(): boolean {
  try {
    return window.localStorage.getItem(ONBOARDING_STORAGE_KEY) !== 'done';
  } catch {
    return false;
  }
}

export function NotesShelfProvider({
  initialNoteId,
  defaultSidebarOpen = true,
  active = true,
  children,
}: {
  initialNoteId?: string | null;
  defaultSidebarOpen?: boolean;
  active?: boolean;
  children: ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const notesQuery = useNotes({ status: 'all' }, active);
  const foldersQuery = useNoteFolders(active);

  const allNotes = useMemo(() => notesQuery.data ?? [], [notesQuery.data]);
  const folders = useMemo(() => foldersQuery.data ?? [], [foldersQuery.data]);

  const activeNotes = useMemo(
    () =>
      allNotes
        .filter((n) => n.status === 'active')
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [allNotes],
  );
  const archivedNotes = useMemo(
    () =>
      allNotes
        .filter((n) => n.status === 'archived')
        .sort((a, b) => (b.archivedAt ?? b.updatedAt) - (a.archivedAt ?? a.updatedAt)),
    [allNotes],
  );

  const [space, setSpace] = useState<NotesSpace>('active');
  const visibleSpaceNotes = space === 'active' ? activeNotes : archivedNotes;

  const folderMap = useMemo(() => {
    const m = new Map<string, NoteFolder>();
    for (const f of folders) m.set(f.id, f);
    return m;
  }, [folders]);

  const { notesByFolder, unfiledNotes } = useMemo(() => {
    const map = new Map<string, NoteItem[]>();
    for (const f of folders) map.set(f.id, []);
    const unfiled: NoteItem[] = [];
    for (const n of visibleSpaceNotes) {
      if (n.folderId && map.has(n.folderId)) {
        map.get(n.folderId)!.push(n);
      } else {
        unfiled.push(n);
      }
    }
    return { notesByFolder: map, unfiledNotes: unfiled };
  }, [folders, visibleSpaceNotes]);

  // ── 历史栈（← / →） ──
  const [history, setHistory] = useState<ShelfRoute[]>(() =>
    initialNoteId ? [{ kind: 'home' }, { kind: 'note', noteId: initialNoteId }] : [{ kind: 'home' }],
  );
  const [histIdx, setHistIdx] = useState(() => (initialNoteId ? 1 : 0));
  const route = useMemo<ShelfRoute>(() => history[histIdx] ?? { kind: 'home' }, [histIdx, history]);

  const pushRoute = useCallback((next: ShelfRoute) => {
    setHistory((prev) => {
      const cur = prev[histIdx];
      if (
        cur &&
        cur.kind === next.kind &&
        ((cur.kind === 'folder' && next.kind === 'folder' && cur.folderId === next.folderId) ||
          (cur.kind === 'note' && next.kind === 'note' && cur.noteId === next.noteId) ||
          cur.kind === 'home')
      ) {
        return prev;
      }
      const trimmed = prev.slice(0, histIdx + 1);
      return [...trimmed, next];
    });
    setHistIdx((idx) => {
      const cur = history[idx];
      if (
        cur &&
        cur.kind === next.kind &&
        ((cur.kind === 'folder' && next.kind === 'folder' && cur.folderId === next.folderId) ||
          (cur.kind === 'note' && next.kind === 'note' && cur.noteId === next.noteId) ||
          cur.kind === 'home')
      ) {
        return idx;
      }
      return idx + 1;
    });
  }, [histIdx, history]);

  const canGoBack = histIdx > 0;
  const canGoForward = histIdx < history.length - 1;
  const goBack = useCallback(() => {
    setHistIdx((i) => Math.max(0, i - 1));
  }, []);
  const goForward = useCallback(() => {
    setHistIdx((i) => Math.min(history.length - 1, i + 1));
  }, [history.length]);

  const [peekFolderId, setPeekFolderId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(defaultSidebarOpen);
  const [sidebarWidth, setSidebarWidthRaw] = useState(224);
  const setSidebarWidth = useCallback((w: number) => {
    setSidebarWidthRaw(Math.max(180, Math.min(320, Math.round(w))));
  }, []);
  const [sidebarDensity, setSidebarDensity] = useState<SidebarDensity>('compact');
  const [sidebarSort, setSidebarSort] = useState<SidebarSort>('date');
  const [groupByDate, setGroupByDate] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState<boolean>(() =>
    initialNoteId ? false : readOnboardingPending(),
  );
  const completeOnboarding = useCallback(() => {
    try {
      window.localStorage.setItem(ONBOARDING_STORAGE_KEY, 'done');
    } catch {
      // ignore
    }
    setOnboardingOpen(false);
  }, []);
  const replayOnboarding = useCallback(() => {
    setOnboardingOpen(true);
  }, []);
  const [canvasScrolled, setCanvasScrolled] = useState(false);
  const [peekNote, setPeekNote] = useState<PeekNoteState | null>(null);
  const [recentlyMovedIds, setRecentlyMovedIds] = useState<Set<string>>(() => new Set());
  const movedTimerRef = useRef<number | null>(null);

  // ── 按需标签页（视频 3：平时隐身，打开 2+ 篇或新建空白标签页才平滑浮现） ──
  const [tabs, setTabs] = useState<ShelfTab[]>(() =>
    initialNoteId ? [{ tabId: `t-${initialNoteId}`, noteId: initialNoteId }] : [],
  );
  const [activeTabId, setActiveTabId] = useState<string | null>(() =>
    initialNoteId ? `t-${initialNoteId}` : null,
  );
  const tabSeqRef = useRef(1);

  const openPeekNote = useCallback((noteId: string, anchor: { x: number; y: number }) => {
    setPeekNote({ noteId, x: anchor.x, y: anchor.y });
  }, []);
  const closePeekNote = useCallback(() => setPeekNote(null), []);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [lastClickedId, setLastClickedId] = useState<string | null>(null);
  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
    setLastClickedId(null);
  }, []);

  const openHome = useCallback(
    (keepPeekFolderId?: string | null) => {
      setPeekFolderId(keepPeekFolderId ?? null);
      setPeekNote(null);
      setCanvasScrolled(false);
      pushRoute({ kind: 'home' });
    },
    [pushRoute],
  );

  const openFolder = useCallback(
    (folderId: string) => {
      setPeekFolderId(null);
      setPeekNote(null);
      setCanvasScrolled(false);
      pushRoute({ kind: 'folder', folderId });
    },
    [pushRoute],
  );

  const openNote = useCallback(
    (noteId: string, fromFolderId?: string | null) => {
      setPeekNote(null);
      setCanvasScrolled(false);
      // 若标签条已有此笔记，直接激活它；否则替换当前激活标签或静默记录为首标签
      setTabs((prev) => {
        const existing = prev.find((tb) => tb.noteId === noteId);
        if (existing) {
          setActiveTabId(existing.tabId);
          return prev;
        }
        if (prev.length === 0) {
          const tid = `t-${++tabSeqRef.current}`;
          setActiveTabId(tid);
          return [{ tabId: tid, noteId }];
        }
        const curIdx = prev.findIndex((tb) => tb.tabId === activeTabId);
        if (curIdx >= 0) {
          const copy = [...prev];
          copy[curIdx] = { ...copy[curIdx]!, noteId };
          return copy;
        }
        const tid = `t-${++tabSeqRef.current}`;
        setActiveTabId(tid);
        return [...prev, { tabId: tid, noteId }];
      });
      pushRoute({ kind: 'note', noteId, fromFolderId: fromFolderId ?? null });
    },
    [activeTabId, pushRoute],
  );

  const openNoteInTab = useCallback(
    (noteId: string) => {
      setPeekNote(null);
      setCanvasScrolled(false);
      setTabs((prev) => {
        const existing = prev.find((tb) => tb.noteId === noteId);
        if (existing) {
          setActiveTabId(existing.tabId);
          return prev;
        }
        const tid = `t-${++tabSeqRef.current}`;
        setActiveTabId(tid);
        return [...prev, { tabId: tid, noteId }];
      });
      pushRoute({ kind: 'note', noteId, fromFolderId: null });
    },
    [pushRoute],
  );

  const openNewBlankTab = useCallback(() => {
    const tid = `t-${++tabSeqRef.current}`;
    setTabs((prev) => [...prev, { tabId: tid, noteId: null }]);
    setActiveTabId(tid);
    setCanvasScrolled(false);
    pushRoute({ kind: 'blank-tab', tabId: tid });
  }, [pushRoute]);

  const activateTab = useCallback(
    (tabId: string) => {
      const target = tabs.find((tb) => tb.tabId === tabId);
      if (!target) return;
      setActiveTabId(tabId);
      setCanvasScrolled(false);
      if (target.noteId) {
        pushRoute({ kind: 'note', noteId: target.noteId, fromFolderId: null });
      } else {
        pushRoute({ kind: 'blank-tab', tabId });
      }
    },
    [pushRoute, tabs],
  );

  const closeTab = useCallback(
    (tabId: string) => {
      setTabs((prev) => {
        const idx = prev.findIndex((tb) => tb.tabId === tabId);
        if (idx < 0) return prev;
        const next = prev.filter((tb) => tb.tabId !== tabId);
        if (activeTabId === tabId) {
          const fallback = next[Math.min(idx, next.length - 1)] ?? null;
          setActiveTabId(fallback ? fallback.tabId : null);
          if (fallback?.noteId) {
            pushRoute({ kind: 'note', noteId: fallback.noteId, fromFolderId: null });
          } else if (fallback) {
            pushRoute({ kind: 'blank-tab', tabId: fallback.tabId });
          } else {
            pushRoute({ kind: 'home' });
          }
        }
        return next;
      });
    },
    [activeTabId, pushRoute],
  );

  const reorderTabs = useCallback((fromIdx: number, toIdx: number) => {
    if (fromIdx === toIdx) return;
    setTabs((prev) => {
      if (fromIdx < 0 || toIdx < 0 || fromIdx >= prev.length || toIdx >= prev.length) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(fromIdx, 1);
      if (!moved) return prev;
      copy.splice(toIdx, 0, moved);
      return copy;
    });
  }, []);

  // 监听来自边缘便签 / 托盘 / 提醒的「在所有笔记中打开指定便签」事件
  useEvent('notes-select', (id) => {
    setSpace('active');
    openNote(id);
  });

  const handleSidebarNoteSelect = useCallback(
    (noteId: string, orderedIds: string[], opts: { shift: boolean; meta: boolean }) => {
      if (opts.shift && lastClickedId) {
        const a = orderedIds.indexOf(lastClickedId);
        const b = orderedIds.indexOf(noteId);
        if (a !== -1 && b !== -1) {
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          setSelectedIds(new Set(orderedIds.slice(lo, hi + 1)));
          return;
        }
      }
      if (opts.meta) {
        setSelectedIds((prev) => {
          const next = new Set(prev);
          if (next.has(noteId)) next.delete(noteId);
          else next.add(noteId);
          return next;
        });
        setLastClickedId(noteId);
        return;
      }
      setSelectedIds(new Set([noteId]));
      setLastClickedId(noteId);
      openNote(noteId);
    },
    [lastClickedId, openNote],
  );

  // ── 笔记本新建/编辑弹窗 ──
  const [folderModal, setFolderModal] = useState<FolderModalState>({
    open: false,
    mode: 'create',
    folder: null,
  });
  const openCreateFolderModal = useCallback(() => {
    setFolderModal({ open: true, mode: 'create', folder: null });
  }, []);
  const openEditFolderModal = useCallback((folder: NoteFolder) => {
    setFolderModal({ open: true, mode: 'edit', folder });
  }, []);
  const closeFolderModal = useCallback(() => {
    setFolderModal((prev) => ({ ...prev, open: false }));
  }, []);

  // ── 业务动作 ──
  const createNote = useCallback(
    async (opts?: { folderId?: string | null; title?: string; body?: string }) => {
      try {
        const targetFolderId =
          opts?.folderId !== undefined
            ? opts.folderId
            : route.kind === 'folder'
              ? route.folderId
              : null;
        const folder = targetFolderId ? folderMap.get(targetFolderId) : undefined;
        const color = folder ? swatchOfFolder(folder.color).defaultNoteColor : undefined;
        const created = await notesApi.create({
          title: opts?.title ?? '',
          body: opts?.body ?? '',
          color,
          folderId: targetFolderId,
          insertTop: true,
        });
        setSpace('active');
        setSelectedIds(new Set([created.id]));
        openNote(created.id, targetFolderId);
        return created;
      } catch (err) {
        notify.error(err);
        return null;
      }
    },
    [folderMap, openNote, route],
  );

  const openTodaysNote = useCallback(async () => {
    const existing = activeNotes.find((n) => isDailyNoteForToday(n, i18n.language));
    if (existing) {
      setSelectedIds(new Set([existing.id]));
      openNote(existing.id, existing.folderId);
      return;
    }
    const title = formatTodaysNoteTitle(i18n.language);
    await createNote({ title, body: '', folderId: null });
  }, [activeNotes, createNote, i18n.language, openNote]);

  const createStarterFolders = useCallback(async () => {
    const raw = t('notes.shelf.starterFolders', { returnObjects: true });
    const names = Array.isArray(raw) ? (raw as string[]) : ['Work', 'Reading', 'Ideas'];
    const colors: NoteFolderColor[] = ['coral', 'blue', 'yellow'];
    try {
      for (let i = 0; i < names.length; i++) {
        await notesApi.createFolder({
          name: names[i]!,
          color: colors[i % colors.length],
        });
      }
    } catch (err) {
      notify.error(err);
    }
  }, [t]);

  const saveFolderModal = useCallback(
    async (name: string, color: NoteFolderColor) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      try {
        if (folderModal.mode === 'edit' && folderModal.folder) {
          await notesApi.updateFolder({ id: folderModal.folder.id, name: trimmed, color });
        } else {
          await notesApi.createFolder({ name: trimmed, color });
        }
        closeFolderModal();
      } catch (err) {
        notify.error(err);
      }
    },
    [closeFolderModal, folderModal],
  );

  const deleteFolder = useCallback(
    async (folder: NoteFolder) => {
      try {
        await notesApi.deleteFolder(folder.id);
        if (route.kind === 'folder' && route.folderId === folder.id) {
          openHome();
        }
        if (peekFolderId === folder.id) setPeekFolderId(null);
      } catch (err) {
        notify.error(err);
      }
    },
    [openHome, peekFolderId, route],
  );

  const reorderFolders = useCallback(async (orderedIds: string[]) => {
    if (orderedIds.length === 0) return;
    try {
      await notesApi.reorderFolders(orderedIds);
    } catch (err) {
      notify.error(err);
    }
  }, []);

  const moveNotesToFolder = useCallback(
    async (ids: string[], folderId: string | null) => {
      if (ids.length === 0) return;
      try {
        const count = await notesApi.moveToFolder(ids, folderId);
        if (count > 0) {
          // 落位后短暂保持药丸高亮，配合侧栏 layout 弹簧扇开让视线自然追踪去向（复刻视频 2 00:05–00:06）
          setRecentlyMovedIds(new Set(ids));
          if (movedTimerRef.current !== null) window.clearTimeout(movedTimerRef.current);
          movedTimerRef.current = window.setTimeout(() => {
            movedTimerRef.current = null;
            setRecentlyMovedIds(new Set());
          }, 1500);
          if (folderId) {
            const name = folderMap.get(folderId)?.name ?? '';
            notify.success(t('notes.shelf.movedToFolder', { count, name }));
          } else {
            notify.success(t('notes.shelf.movedToUnfiled', { count }));
          }
        }
      } catch (err) {
        notify.error(err);
      }
    },
    [folderMap, t],
  );

  const { refetch: refreshNotes } = notesQuery;
  const toggleCardTodo = useCallback(async (note: NoteItem, lineIndex: number, inlineIndex?: number) => {
    await setNoteTodo(note, lineIndex, inlineIndex).catch(() => refreshNotes());
  }, [refreshNotes]);

  const archiveNotes = useCallback(
    async (ids: string[], archived: boolean) => {
      if (ids.length === 0) return;
      try {
        await notesApi.setStatus(ids, archived ? 'archived' : 'active');
        if (route.kind === 'note' && ids.includes(route.noteId)) {
          goBack();
        }
      } catch (err) {
        notify.error(err);
      }
    },
    [goBack, route],
  );

  const deleteNotes = useCallback(
    async (ids: string[]) => {
      if (ids.length === 0) return;
      try {
        await notesApi.remove(ids);
        if (route.kind === 'note' && ids.includes(route.noteId)) {
          openHome();
        }
        clearSelection();
      } catch (err) {
        notify.error(err);
      }
    },
    [clearSelection, openHome, route],
  );

  const popOutToDesktop = useCallback(async (noteId: string) => {
    try {
      await notesApi.openEditor(noteId);
    } catch (err) {
      notify.error(err);
    }
  }, []);

  const tearOffTabToDesktop = useCallback(
    async (tabId: string) => {
      const target = tabs.find((tb) => tb.tabId === tabId);
      if (!target?.noteId) return;
      await popOutToDesktop(target.noteId);
      closeTab(tabId);
    },
    [closeTab, popOutToDesktop, tabs],
  );

  const importNotes = useCallback(async () => {
    try {
      const res = await notesApi.importNotes();
      if (res.imported + res.updated > 0) {
        notify.success(t('notes.importedCount', { count: res.imported + res.updated }));
      }
    } catch (err) {
      notify.error(err);
    }
  }, [t]);

  const exportAllNotes = useCallback(async () => {
    try {
      const ids = allNotes.map((n) => n.id);
      if (ids.length === 0) return;
      const count = await notesApi.exportNotes(ids, 'markdown');
      if (count > 0) {
        notify.success(t('notes.exportedCount', { count }));
      }
    } catch (err) {
      notify.error(err);
    }
  }, [allNotes, t]);

  const syncNow = useCallback(async () => {
    try {
      await notesApi.syncNow();
      await notesApi.syncFolderNow();
      notify.success(t('notes.syncedOk'));
    } catch (err) {
      notify.error(err);
    }
  }, [t]);

  // ── 物理叠牌拖拽引擎（Pointer Capture 自由追踪 + data-drop-folder 命中） ──
  const [dragState, setDragState] = useState<StackedDragState | null>(null);
  const dragRef = useRef<StackedDragState | null>(null);
  dragRef.current = dragState;
  const noteMapRef = useRef<Map<string, NoteItem>>(new Map());
  noteMapRef.current = useMemo(() => {
    const m = new Map<string, NoteItem>();
    for (const n of allNotes) m.set(n.id, n);
    return m;
  }, [allNotes]);
  const folderMapRef = useRef(folderMap);
  folderMapRef.current = folderMap;
  const moveRef = useRef(moveNotesToFolder);
  moveRef.current = moveNotesToFolder;

  const beginStackedDrag = useCallback(
    (noteIds: string[], startX: number, startY: number) => {
      const uniqueIds = Array.from(new Set(noteIds));
      if (uniqueIds.length === 0) return;
      const titles = uniqueIds.map((id) => {
        const n = noteMapRef.current.get(id);
        return n?.title.trim() || t('notes.shelf.untitled');
      });

      let activated = false;
      const onMove = (e: PointerEvent) => {
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (!activated) {
          if (Math.hypot(dx, dy) < 6) return;
          activated = true;
          document.body.classList.add('is-shelf-dragging');
        }
        // 查找光标下方的笔记本落点（侧栏文件夹行或书架精装封面）
        const hit = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
        const dropEl = hit?.closest<HTMLElement>('[data-drop-folder]');
        const fid = dropEl?.dataset.dropFolder ?? null;
        const fname =
          fid === '__unfiled__'
            ? t('notes.shelf.moveToUnfiled')
            : fid
              ? folderMapRef.current.get(fid)?.name ?? null
              : null;

        setDragState({
          active: true,
          noteIds: uniqueIds,
          titles,
          x: e.clientX,
          y: e.clientY,
          startX,
          startY,
          hoverFolderId: fid,
          hoverFolderName: fname,
        });
      };

      const finish = () => {
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', finish, true);
        window.removeEventListener('pointercancel', finish, true);
        document.body.classList.remove('is-shelf-dragging');
        const cur = dragRef.current;
        setDragState(null);
        if (activated && cur?.hoverFolderId) {
          const targetId = cur.hoverFolderId === '__unfiled__' ? null : cur.hoverFolderId;
          void moveRef.current(cur.noteIds, targetId);
        }
      };

      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', finish, true);
      window.addEventListener('pointercancel', finish, true);
    },
    [t],
  );

  // ── 便签工作台快捷键（Ctrl+N 新建笔记、Ctrl+Shift+N 新建笔记本、Ctrl+O 快速打开、Ctrl+\ 切换侧栏；Ctrl+K 交由全局聚合搜索） ──
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const mod = e.ctrlKey || e.metaKey;
      const target = e.target as HTMLElement | null;
      const inEditable =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.isContentEditable;

      if (mod && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === 'o') {
          e.preventDefault();
          setCommandOpen((v) => !v);
          return;
        }
        if (k === 'n' && e.shiftKey) {
          e.preventDefault();
          openCreateFolderModal();
          return;
        }
        if (k === 'n' && !e.shiftKey) {
          e.preventDefault();
          void createNote();
          return;
        }
        if (k === 't' && !e.shiftKey) {
          e.preventDefault();
          openNewBlankTab();
          return;
        }
        if (k === 'w' && !e.shiftKey && tabs.length > 1 && activeTabId) {
          e.preventDefault();
          closeTab(activeTabId);
          return;
        }
        if (k === '\\' || (k === 's' && e.shiftKey)) {
          e.preventDefault();
          setSidebarOpen((v) => !v);
          return;
        }
        if (k === '[' && !inEditable) {
          e.preventDefault();
          goBack();
          return;
        }
        if (k === ']' && !inEditable) {
          e.preventDefault();
          goForward();
          return;
        }
      }
      if (e.key === 'Escape') {
        if (peekNote) {
          e.preventDefault();
          setPeekNote(null);
          return;
        }
        if (peekFolderId && !commandOpen && !folderModal.open) {
          setPeekFolderId(null);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeTabId,
    closeTab,
    commandOpen,
    createNote,
    folderModal.open,
    goBack,
    goForward,
    openCreateFolderModal,
    openNewBlankTab,
    peekFolderId,
    peekNote,
    tabs.length,
  ]);

  const value = useMemo<NotesShelfController>(
    () => ({
      allNotes,
      activeNotes,
      archivedNotes,
      visibleSpaceNotes,
      folders,
      folderMap,
      notesByFolder,
      unfiledNotes,
      isLoading: notesQuery.isLoading || foldersQuery.isLoading,
      route,
      canGoBack,
      canGoForward,
      goBack,
      goForward,
      openHome,
      openFolder,
      openNote,
      peekFolderId,
      setPeekFolderId,
      tabs,
      activeTabId,
      openNoteInTab,
      openNewBlankTab,
      activateTab,
      closeTab,
      reorderTabs,
      tearOffTabToDesktop,
      peekNote,
      openPeekNote,
      closePeekNote,
      canvasScrolled,
      setCanvasScrolled,
      searchQuery,
      setSearchQuery,
      sidebarOpen,
      setSidebarOpen,
      sidebarWidth,
      setSidebarWidth,
      sidebarDensity,
      setSidebarDensity,
      sidebarSort,
      setSidebarSort,
      groupByDate,
      setGroupByDate,
      space,
      setSpace,
      selectedIds,
      recentlyMovedIds,
      lastClickedId,
      setSelectedIds,
      clearSelection,
      handleSidebarNoteSelect,
      dragState,
      beginStackedDrag,
      commandOpen,
      setCommandOpen,
      onboardingOpen,
      completeOnboarding,
      replayOnboarding,
      folderModal,
      openCreateFolderModal,
      openEditFolderModal,
      closeFolderModal,
      createNote,
      openTodaysNote,
      createStarterFolders,
      saveFolderModal,
      deleteFolder,
      reorderFolders,
      moveNotesToFolder,
      toggleCardTodo,
      archiveNotes,
      deleteNotes,
      popOutToDesktop,
      importNotes,
      exportAllNotes,
      syncNow,
    }),
    [
      activeNotes,
      activeTabId,
      activateTab,
      allNotes,
      archiveNotes,
      archivedNotes,
      beginStackedDrag,
      canGoBack,
      canGoForward,
      canvasScrolled,
      clearSelection,
      closeFolderModal,
      closePeekNote,
      closeTab,
      commandOpen,
      completeOnboarding,
      createNote,
      createStarterFolders,
      deleteFolder,
      deleteNotes,
      dragState,
      exportAllNotes,
      folderMap,
      folderModal,
      folders,
      foldersQuery.isLoading,
      goBack,
      goForward,
      groupByDate,
      handleSidebarNoteSelect,
      importNotes,
      lastClickedId,
      moveNotesToFolder,
      notesByFolder,
      notesQuery.isLoading,
      onboardingOpen,
      openCreateFolderModal,
      openEditFolderModal,
      openFolder,
      openHome,
      openNewBlankTab,
      openNote,
      openNoteInTab,
      openPeekNote,
      openTodaysNote,
      peekFolderId,
      peekNote,
      popOutToDesktop,
      recentlyMovedIds,
      reorderFolders,
      reorderTabs,
      replayOnboarding,
      route,
      saveFolderModal,
      searchQuery,
      selectedIds,
      setSidebarWidth,
      sidebarDensity,
      sidebarOpen,
      sidebarSort,
      sidebarWidth,
      space,
      syncNow,
      tabs,
      tearOffTabToDesktop,
      toggleCardTodo,
      unfiledNotes,
      visibleSpaceNotes,
    ],
  );

  return <NotesShelfContext.Provider value={value}>{children}</NotesShelfContext.Provider>;
}
