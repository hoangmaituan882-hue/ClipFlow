// 可折叠毛玻璃侧边栏（融合视频 2 + 视频 3）：
// - 主窗口下平滑接管左侧主导航栏，并在顶部提供「← 返回主导航」按钮；
// - 顶部「全部笔记 ▾」展开视图控制抽屉（精简树 Compact / 摘要列表 Notes、按日期/名称排序、按日期分组开关）；
// - 文件夹折叠树 + 未归类便签 + Shift 连续块选中 + Ctrl/Cmd 隔行药丸选中 + 物理叠牌拖拽进文件夹；
// - 底部精致空间切换圆点胶囊（活跃笔记 ● / 已归档 ○）。

import { AnimatePresence, motion } from 'framer-motion';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Cloud,
  Download,
  Eye,
  FolderPlus,
  Home,
  PanelLeftClose,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { NoteItem } from '@/lib/types';
import { confirmDialog } from '@/ui/overlays';
import { splitNoteBodyAndAudio } from '@/views/notes/noteAudio';
import { splitNoteBodyAndImages } from '@/views/notes/noteImages';
import { formatCompactPreview } from '@/views/notes/noteMarkdown';

import { dateGroupKeyOf, formatCompactStamp, swatchOfFolder } from './folderTheme';
import { useNotesShelf } from './useNotesShelfState';

interface NotesFrostedSidebarProps {
  /** 主窗口模式下传入，点击顶部返回切回软件主导航栏 */
  onBackToMainNav?: () => void;
  /** 独立窗口模式下顶部已有红黄绿+侧栏开关，不重复渲染窗口顶区 */
  embeddedInMain?: boolean;
}

const SPRING_PANEL = { type: 'spring' as const, stiffness: 460, damping: 36, mass: 0.85 };

function cleanSnippet(note: NoteItem, emptyText: string): string {
  const { bodyWithoutAudio } = splitNoteBodyAndAudio(note.body);
  const { textBody: plain } = splitNoteBodyAndImages(bodyWithoutAudio);
  const s = formatCompactPreview(plain).trim();
  return s || emptyText;
}

export function NotesFrostedSidebar({
  onBackToMainNav,
  embeddedInMain = false,
}: NotesFrostedSidebarProps) {
  const { t, i18n } = useTranslation();
  const shelf = useNotesShelf();

  const [controlsOpen, setControlsOpen] = useState(false);
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(() => new Set());

  const toggleFolderCollapse = (id: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const sortNotes = useMemo(() => {
    return (list: NoteItem[]) => {
      const copy = [...list];
      if (shelf.sidebarSort === 'name') {
        copy.sort((a, b) =>
          (a.title || t('notes.shelf.untitled')).localeCompare(
            b.title || t('notes.shelf.untitled'),
            i18n.language,
          ),
        );
      } else {
        copy.sort((a, b) => b.updatedAt - a.updatedAt);
      }
      return copy;
    };
  }, [i18n.language, shelf.sidebarSort, t]);

  // 扁平有序 ID 列表（供 Shift 连续框选）
  const orderedIds = useMemo(() => {
    if (shelf.groupByDate) {
      return sortNotes(shelf.visibleSpaceNotes).map((n) => n.id);
    }
    const ids: string[] = [];
    for (const n of sortNotes(shelf.unfiledNotes)) ids.push(n.id);
    for (const f of shelf.folders) {
      if (collapsedFolders.has(f.id)) continue;
      const list = sortNotes(shelf.notesByFolder.get(f.id) ?? []);
      for (const n of list) ids.push(n.id);
    }
    return ids;
  }, [
    collapsedFolders,
    shelf.folders,
    shelf.groupByDate,
    shelf.notesByFolder,
    shelf.unfiledNotes,
    shelf.visibleSpaceNotes,
    sortNotes,
  ]);

  const dateGroups = useMemo(() => {
    if (!shelf.groupByDate) return [];
    const sorted = sortNotes(shelf.visibleSpaceNotes);
    const groups: { key: string; label: string; items: NoteItem[] }[] = [];
    const labels = {
      today: t('notes.shelf.today'),
      yesterday: t('notes.shelf.yesterday'),
    };
    for (const n of sorted) {
      const { key, label } = dateGroupKeyOf(n.updatedAt, i18n.language, labels);
      let g = groups.find((x) => x.key === key);
      if (!g) {
        g = { key, label, items: [] };
        groups.push(g);
      }
      g.items.push(n);
    }
    return groups;
  }, [i18n.language, shelf.groupByDate, shelf.visibleSpaceNotes, sortNotes, t]);

  const activeNoteId = shelf.route.kind === 'note' ? shelf.route.noteId : null;
  const draggingSet = useMemo(
    () => new Set(shelf.dragState?.active ? shelf.dragState.noteIds : []),
    [shelf.dragState],
  );

  const renderNoteRows = (items: NoteItem[], indented: boolean) => {
    return items.map((note, idx) => {
      const isSelected = shelf.selectedIds.has(note.id);
      const isLanded = shelf.recentlyMovedIds.has(note.id);
      const isActive = activeNoteId === note.id;
      const isDragging = draggingSet.has(note.id);
      const prevSel = idx > 0 && shelf.selectedIds.has(items[idx - 1]!.id);
      const nextSel = idx < items.length - 1 && shelf.selectedIds.has(items[idx + 1]!.id);
      const blockClass = isSelected
        ? prevSel && nextSel
          ? ' is-block-mid'
          : prevSel
            ? ' is-block-end'
            : nextSel
              ? ' is-block-start'
              : ' is-block-single'
        : '';

      const title = note.title.trim() || t('notes.shelf.untitled');
      const snippet =
        shelf.sidebarDensity === 'notes' ? cleanSnippet(note, t('notes.shelf.emptyBody')) : '';

      return (
        <motion.div
          key={note.id}
          layout="position"
          transition={{ layout: { type: 'spring', stiffness: 460, damping: 34, mass: 0.8 } }}
          role="button"
          tabIndex={0}
          className={`ns-sb-note${indented ? ' is-indented' : ''}${isActive ? ' is-active' : ''}${isSelected ? ' is-selected' : ''}${isLanded ? ' is-landed-pill' : ''}${blockClass}${isDragging ? ' is-drag-ghost' : ''}${shelf.sidebarDensity === 'notes' ? ' is-rich' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            if (e.altKey) {
              const rect = e.currentTarget.getBoundingClientRect();
              shelf.openPeekNote(note.id, { x: rect.right + 12, y: rect.top - 12 });
              return;
            }
            shelf.handleSidebarNoteSelect(note.id, orderedIds, {
              shift: e.shiftKey,
              meta: e.ctrlKey || e.metaKey,
            });
          }}
          onAuxClick={(e) => {
            if (e.button === 1) {
              e.preventDefault();
              e.stopPropagation();
              shelf.openNoteInTab(note.id);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              shelf.openNote(note.id, note.folderId);
            } else if (e.key === ' ') {
              e.preventDefault();
              const rect = e.currentTarget.getBoundingClientRect();
              shelf.openPeekNote(note.id, { x: rect.right + 12, y: rect.top - 12 });
            }
          }}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            const target = e.target as HTMLElement | null;
            if (target?.closest('.ns-sb-note__peek')) return;
            const idsToDrag = shelf.selectedIds.has(note.id)
              ? Array.from(shelf.selectedIds)
              : [note.id];
            shelf.beginStackedDrag(idsToDrag, e.clientX, e.clientY);
          }}
        >
          <div className="ns-sb-note__row">
            <span className="ns-sb-note__title">{title}</span>
            <button
              type="button"
              className="ns-sb-note__peek"
              title={t('notes.shelf.quickPeek')}
              aria-label={t('notes.shelf.quickPeek')}
              onClick={(e) => {
                e.stopPropagation();
                const rect = e.currentTarget.getBoundingClientRect();
                shelf.openPeekNote(note.id, { x: rect.right + 14, y: rect.top - 14 });
              }}
            >
              <Eye size={11.5} strokeWidth={2} />
            </button>
          </div>
          {shelf.sidebarDensity === 'notes' && (
            <span className="ns-sb-note__meta">
              <span className="ns-sb-note__time">{formatCompactStamp(note.updatedAt)}</span>
              <span className="ns-sb-note__sep">·</span>
              <span className="ns-sb-note__snippet">{snippet}</span>
            </span>
          )}
        </motion.div>
      );
    });
  };

  return (
    <aside
      className={`ns-sidebar${embeddedInMain ? ' is-in-main' : ''}`}
      onClick={() => shelf.clearSelection()}
    >
      {/* 主窗口形态切换顶栏：← 返回主导航 + 收起侧栏 */}
      {embeddedInMain && (
        <div className="ns-sb-main-head" data-tauri-drag-region>
          {onBackToMainNav && (
            <button
              type="button"
              className="ns-sb-back-nav"
              onClick={onBackToMainNav}
              title={t('notes.shelf.backToNav')}
            >
              <ArrowLeft size={14} strokeWidth={2} />
              <span>{t('notes.shelf.backToNav')}</span>
            </button>
          )}
          <button
            type="button"
            className="ns-sb-icon-btn"
            onClick={() => shelf.setSidebarOpen(false)}
            title={t('notes.shelf.toggleSidebar')}
            aria-label={t('notes.shelf.toggleSidebar')}
          >
            <PanelLeftClose size={15} strokeWidth={1.7} />
          </button>
        </div>
      )}

      {/* 顶部空间标题胶囊（点击原地展开视频 3 风格的 View / Sort / Group 抽屉） */}
      <div className="ns-sb-vault-wrap">
        <button
          type="button"
          className={`ns-sb-vault-btn${controlsOpen ? ' is-open' : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            setControlsOpen((v) => !v);
          }}
        >
          <span className="ns-sb-vault-btn__label">
            {shelf.space === 'active' ? t('notes.shelf.activeSpace') : t('notes.shelf.archivedSpace')}
          </span>
          <ChevronDown
            size={13}
            strokeWidth={2}
            className={`ns-sb-vault-btn__chev${controlsOpen ? ' is-open' : ''}`}
          />
        </button>
        <div className="ns-sb-vault-actions">
          <button
            type="button"
            className="ns-sb-icon-btn"
            onClick={(e) => {
              e.stopPropagation();
              shelf.openHome();
            }}
            data-active={shelf.route.kind === 'home'}
            title={t('notes.shelf.all')}
            aria-label={t('notes.shelf.all')}
          >
            <Home size={14} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className="ns-sb-icon-btn"
            onClick={(e) => {
              e.stopPropagation();
              void shelf.createNote();
            }}
            title={t('notes.shelf.newNote')}
            aria-label={t('notes.shelf.newNote')}
          >
            <Plus size={15} strokeWidth={1.9} />
          </button>
        </div>
      </div>

      {/* 视频 3 原位视图控制抽屉 */}
      <AnimatePresence initial={false}>
        {controlsOpen && (
          <motion.div
            className="ns-sb-drawer"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={SPRING_PANEL}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="ns-sb-drawer__inner">
              <div className="ns-sb-drawer__label">{t('notes.shelf.viewLabel')}</div>
              <div className="ns-sb-seg">
                <button
                  type="button"
                  className={shelf.sidebarDensity === 'compact' ? 'is-active' : ''}
                  onClick={() => shelf.setSidebarDensity('compact')}
                >
                  {t('notes.shelf.viewCompact')}
                </button>
                <button
                  type="button"
                  className={shelf.sidebarDensity === 'notes' ? 'is-active' : ''}
                  onClick={() => shelf.setSidebarDensity('notes')}
                >
                  {t('notes.shelf.viewNotes')}
                </button>
              </div>

              {/* 复刻视频 3 00:05–00:06：切到摘要（Notes）视图时渐进展开排序与按日期分组控件 */}
              <AnimatePresence initial={false}>
                {shelf.sidebarDensity === 'notes' && (
                  <motion.div
                    className="ns-sb-drawer__progressive"
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: 'auto', opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={SPRING_PANEL}
                  >
                    <div className="ns-sb-drawer__progressive-inner">
                      <div className="ns-sb-drawer__label">{t('notes.shelf.sortBy')}</div>
                      <div className="ns-sb-seg">
                        <button
                          type="button"
                          className={shelf.sidebarSort === 'date' ? 'is-active' : ''}
                          onClick={() => shelf.setSidebarSort('date')}
                        >
                          {t('notes.shelf.sortDate')}
                        </button>
                        <button
                          type="button"
                          className={shelf.sidebarSort === 'name' ? 'is-active' : ''}
                          onClick={() => shelf.setSidebarSort('name')}
                        >
                          {t('notes.shelf.sortName')}
                        </button>
                      </div>

                      <label className="ns-sb-switch-row">
                        <span>{t('notes.shelf.groupByDate')}</span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={shelf.groupByDate}
                          className={`ns-sb-switch${shelf.groupByDate ? ' is-on' : ''}`}
                          onClick={() => shelf.setGroupByDate(!shelf.groupByDate)}
                        >
                          <span className="ns-sb-switch__thumb" />
                        </button>
                      </label>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              <div className="ns-sb-drawer__sep" />
              <button
                type="button"
                className="ns-sb-drawer__action"
                onClick={() => {
                  setControlsOpen(false);
                  shelf.openCreateFolderModal();
                }}
              >
                <FolderPlus size={13} strokeWidth={1.8} />
                <span>{t('notes.shelf.newFolder')}</span>
              </button>
              <button
                type="button"
                className="ns-sb-drawer__action"
                onClick={() => {
                  setControlsOpen(false);
                  void shelf.importNotes();
                }}
              >
                <Upload size={13} strokeWidth={1.8} />
                <span>{t('notes.shelf.importAction')}</span>
              </button>
              <button
                type="button"
                className="ns-sb-drawer__action"
                onClick={() => {
                  setControlsOpen(false);
                  void shelf.exportAllNotes();
                }}
              >
                <Download size={13} strokeWidth={1.8} />
                <span>{t('notes.shelf.exportAction')}</span>
              </button>
              <button
                type="button"
                className="ns-sb-drawer__action"
                onClick={() => {
                  setControlsOpen(false);
                  void shelf.syncNow();
                }}
              >
                <Cloud size={13} strokeWidth={1.8} />
                <span>{t('notes.shelf.syncAction')}</span>
              </button>
              <button
                type="button"
                className="ns-sb-drawer__action"
                onClick={() => {
                  setControlsOpen(false);
                  shelf.replayOnboarding();
                }}
              >
                <Sparkles size={13} strokeWidth={1.8} />
                <span>{t('notes.shelf.replayOnboarding')}</span>
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 树形目录 / 日期分组滚动区 */}
      <div className="ns-sb-scroll">
        {shelf.groupByDate ? (
          dateGroups.length === 0 ? (
            <div className="ns-sb-empty">
              {shelf.space === 'archived' ? t('notes.shelf.emptyArchived') : t('notes.shelf.emptyBody')}
            </div>
          ) : (
            dateGroups.map((group) => (
              <div key={group.key} className="ns-sb-date-group">
                <div className="ns-sb-date-group__head">{group.label}</div>
                <div className="ns-sb-note-list">{renderNoteRows(group.items, false)}</div>
              </div>
            ))
          )
        ) : (
          <>
            {/* 未归类便签落点（拖到此处可移出笔记本） */}
            <div
              className={`ns-sb-unfiled-zone${shelf.dragState?.hoverFolderId === '__unfiled__' ? ' is-drop-target' : ''}`}
              data-drop-folder="__unfiled__"
            >
              {shelf.unfiledNotes.length > 0 && (
                <div className="ns-sb-note-list">
                  {renderNoteRows(sortNotes(shelf.unfiledNotes), false)}
                </div>
              )}
              {shelf.dragState?.active && shelf.unfiledNotes.length === 0 && (
                <div className="ns-sb-unfiled-drop-hint">{t('notes.shelf.moveToUnfiled')}</div>
              )}
            </div>

            {/* 笔记本折叠树 */}
            {shelf.folders.map((folder) => {
              const items = sortNotes(shelf.notesByFolder.get(folder.id) ?? []);
              const collapsed = collapsedFolders.has(folder.id);
              const isDropTarget = shelf.dragState?.hoverFolderId === folder.id;
              const isFolderActive =
                shelf.route.kind === 'folder' && shelf.route.folderId === folder.id;
              const swatch = swatchOfFolder(folder.color);

              return (
                <div key={folder.id} className="ns-sb-folder-group">
                  <div
                    className={`ns-sb-folder-row${isDropTarget ? ' is-drop-target' : ''}${isFolderActive ? ' is-active' : ''}`}
                    data-drop-folder={folder.id}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleFolderCollapse(folder.id);
                    }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      shelf.openFolder(folder.id);
                    }}
                  >
                    <span
                      className="ns-sb-folder-row__dot"
                      style={{ background: swatch.accent }}
                    />
                    <span className="ns-sb-folder-row__name">{folder.name}</span>
                    <span className="ns-sb-folder-row__chev">
                      {collapsed ? (
                        <ChevronRight size={12} strokeWidth={2} />
                      ) : (
                        <ChevronDown size={12} strokeWidth={2} />
                      )}
                    </span>
                    <span className="ns-sb-folder-row__hover-acts">
                      <button
                        type="button"
                        className="ns-sb-folder-row__act"
                        title={t('notes.shelf.newNote')}
                        aria-label={t('notes.shelf.newNote')}
                        onClick={(e) => {
                          e.stopPropagation();
                          void shelf.createNote({ folderId: folder.id });
                        }}
                      >
                        <Plus size={11.5} strokeWidth={2.2} />
                      </button>
                      <button
                        type="button"
                        className="ns-sb-folder-row__act"
                        title={t('notes.shelf.renameFolder')}
                        aria-label={t('notes.shelf.renameFolder')}
                        onClick={(e) => {
                          e.stopPropagation();
                          shelf.openEditFolderModal(folder);
                        }}
                      >
                        <Pencil size={10.5} strokeWidth={2.1} />
                      </button>
                    </span>
                    <span className="ns-sb-folder-row__count cn-numeric">{items.length}</span>
                  </div>

                  <AnimatePresence initial={false}>
                    {!collapsed && items.length > 0 && (
                      <motion.div
                        className="ns-sb-folder-children"
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                      >
                        <div className="ns-sb-note-list">{renderNoteRows(items, true)}</div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              );
            })}
          </>
        )}
      </div>

      {/* 多选悬浮批量操作胶囊（选中 >= 2 篇时丝滑浮出） */}
      <AnimatePresence>
        {shelf.selectedIds.size > 1 && (
          <motion.div
            className="ns-sb-bulk"
            initial={{ opacity: 0, y: 8, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 6, scale: 0.95 }}
            transition={{ type: 'spring', stiffness: 480, damping: 34 }}
            onClick={(e) => e.stopPropagation()}
          >
            <span className="ns-sb-bulk__label cn-numeric">
              {t('notes.shelf.selectedBulk', { count: shelf.selectedIds.size })}
            </span>
            <div className="ns-sb-bulk__btns">
              <button
                type="button"
                className="ns-sb-bulk__btn"
                title={shelf.space === 'archived' ? t('notes.unarchive') : t('notes.archive')}
                onClick={() => {
                  const ids = Array.from(shelf.selectedIds);
                  void shelf.archiveNotes(ids, shelf.space !== 'archived');
                  shelf.clearSelection();
                }}
              >
                {shelf.space === 'archived' ? (
                  <ArchiveRestore size={12.5} strokeWidth={2} />
                ) : (
                  <Archive size={12.5} strokeWidth={2} />
                )}
              </button>
              <button
                type="button"
                className="ns-sb-bulk__btn is-danger"
                title={t('common.delete')}
                onClick={() => {
                  const ids = Array.from(shelf.selectedIds);
                  void confirmDialog({
                    title: t('notes.deleteConfirmTitle'),
                    body: t('notes.deleteConfirmDesc'),
                    confirmLabel: t('common.delete'),
                    danger: true,
                  }).then((ok) => {
                    if (ok) void shelf.deleteNotes(ids);
                  });
                }}
              >
                <Trash2 size={12.5} strokeWidth={2} />
              </button>
              <button
                type="button"
                className="ns-sb-bulk__btn"
                title={t('common.cancel')}
                onClick={shelf.clearSelection}
              >
                <X size={12.5} strokeWidth={2} />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 底部空间圆点切换胶囊（复刻视频 2/3 的底栏小圆点：活跃 ● / 归档 ○） */}
      <div className="ns-sb-footer" onClick={(e) => e.stopPropagation()}>
        <div className="ns-sb-pager" role="tablist" aria-label={t('notes.shelf.activeSpace')}>
          <button
            type="button"
            role="tab"
            aria-selected={shelf.space === 'active'}
            className={`ns-sb-pager__dot${shelf.space === 'active' ? ' is-active' : ''}`}
            onClick={() => shelf.setSpace('active')}
            title={t('notes.shelf.activeSpace')}
          />
          <button
            type="button"
            role="tab"
            aria-selected={shelf.space === 'archived'}
            className={`ns-sb-pager__dot${shelf.space === 'archived' ? ' is-active' : ''}`}
            onClick={() => shelf.setSpace('archived')}
            title={`${t('notes.shelf.archivedSpace')} (${shelf.archivedNotes.length})`}
          />
        </div>
      </div>

      {/* 视频 3 右边缘可拖拽调节宽度热区（180px–320px） */}
      {!embeddedInMain && (
        <div
          className="ns-sb-resizer"
          aria-hidden="true"
          onPointerDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const startX = e.clientX;
            const startW = shelf.sidebarWidth;
            const onMove = (ev: PointerEvent) => {
              shelf.setSidebarWidth(startW + (ev.clientX - startX));
            };
            const onUp = () => {
              window.removeEventListener('pointermove', onMove, true);
              window.removeEventListener('pointerup', onUp, true);
            };
            window.addEventListener('pointermove', onMove, true);
            window.addEventListener('pointerup', onUp, true);
          }}
        />
      )}
    </aside>
  );
}
