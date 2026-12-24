// 杂志手账首页 + 文件夹详情 Hero 视图 + 原位实时搜索形变（1:1 复刻视频 1 的节奏与呼吸感）。

import { AnimatePresence, motion } from 'framer-motion';
import { ChevronLeft, Layers, Pencil, Plus, Search, Trash2, X } from 'lucide-react';
import { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { isMac } from '@/lib/platform';
import { notes as notesApi } from '@/lib/ipc/workspace';
import { confirmDialog, notify } from '@/ui/host';

import { formatHeroDate } from './folderTheme';
import { GlossyNotebookCover, NotebookShelf } from './NotebookShelf';
import { NotePreviewCard } from './NotePreviewCard';
import { useNotesShelf } from './useNotesShelfState';

const VIEW_EASE = [0.22, 1, 0.36, 1] as const;

export function NotesShelfHome() {
  const { t, i18n } = useTranslation();
  const shelf = useNotesShelf();
  const searchInputRef = useRef<HTMLInputElement>(null);

  const heroDate = useMemo(() => formatHeroDate(i18n.language), [i18n.language]);
  const mod = isMac ? '⌘' : 'Ctrl+';

  const trimmedQuery = shelf.searchQuery.trim().toLowerCase();

  // 原位实时搜索：保留所属笔记本色彩记忆边
  const searchResults = useMemo(() => {
    if (!trimmedQuery) return [];
    return shelf.visibleSpaceNotes.filter((n) => {
      const title = n.title.toLowerCase();
      const body = n.body.toLowerCase();
      const folderName = n.folderId
        ? (shelf.folderMap.get(n.folderId)?.name.toLowerCase() ?? '')
        : '';
      return (
        title.includes(trimmedQuery) ||
        body.includes(trimmedQuery) ||
        folderName.includes(trimmedQuery)
      );
    });
  }, [shelf.folderMap, shelf.visibleSpaceNotes, trimmedQuery]);

  // ── 视图 B：文件夹详情页（Stage 3 共享元素 Hero 封面 + 3 列同色细边卡片网格） ──
  if (shelf.route.kind === 'folder') {
    const folder = shelf.folderMap.get(shelf.route.folderId);
    if (!folder) {
      return null;
    }
    const folderNotes = shelf.notesByFolder.get(folder.id) ?? [];

    return (
      <div
        className="ns-canvas-scroll"
        onScroll={(e) => shelf.setCanvasScrolled(e.currentTarget.scrollTop > 10)}
        onClick={() => shelf.setPeekFolderId(null)}
      >
        <div className="ns-canvas-inner">
          <div className="ns-folder-nav">
            <button
              type="button"
              className="ns-back-pill"
              onClick={() => shelf.openHome(folder.id)}
            >
              <ChevronLeft size={14} strokeWidth={2.2} />
              <span>{t('notes.shelf.all')}</span>
            </button>

            <div className="ns-folder-nav__actions">
              <button
                type="button"
                className="ns-subtle-btn"
                onClick={() => void shelf.createNote({ folderId: folder.id })}
              >
                <Plus size={14} strokeWidth={2} />
                <span>{t('notes.shelf.newNote')}</span>
              </button>
              <button
                type="button"
                className="ns-subtle-btn"
                onClick={() => {
                  void notesApi
                    .stackCreate({
                      title: folder.name,
                      sourceFolderId: folder.id,
                    })
                    .then(() => notify.success(t('notes.stack.opened')))
                    .catch(notify.error);
                }}
              >
                <Layers size={13.5} strokeWidth={1.9} />
                <span>{t('notes.stack.openFolderAsStack')}</span>
              </button>
              <button
                type="button"
                className="ns-subtle-icon-btn"
                title={t('notes.shelf.renameFolder')}
                aria-label={t('notes.shelf.renameFolder')}
                onClick={() => shelf.openEditFolderModal(folder)}
              >
                <Pencil size={13} strokeWidth={1.9} />
              </button>
              <button
                type="button"
                className="ns-subtle-icon-btn is-danger"
                title={t('notes.shelf.deleteFolder')}
                aria-label={t('notes.shelf.deleteFolder')}
                onClick={() => {
                  void confirmDialog({
                    title: t('notes.shelf.deleteFolder'),
                    body: t('notes.shelf.deleteFolderDesc', { name: folder.name }),
                    confirmLabel: t('common.delete'),
                    danger: true,
                  }).then((ok) => {
                    if (ok) void shelf.deleteFolder(folder);
                  });
                }}
              >
                <Trash2 size={13} strokeWidth={1.9} />
              </button>
            </div>
          </div>

          <header className="ns-folder-hero">
            <GlossyNotebookCover folder={folder} count={folderNotes.length} hero />
            <motion.div
              className="ns-folder-hero__meta"
              initial={{ opacity: 0, x: -8 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.24, ease: VIEW_EASE }}
            >
              <h1 className="ns-folder-hero__title">{folder.name}</h1>
              <p className="ns-folder-hero__sub cn-numeric">
                {t('notes.shelf.notesCount', { count: folderNotes.length })} ·{' '}
                {t('notes.shelf.recentlyEditedSub')}
              </p>
            </motion.div>
          </header>

          {folderNotes.length === 0 ? (
            <motion.div
              className="ns-empty-block"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
            >
              <p>{t('notes.shelf.emptyFolder')}</p>
              <button
                type="button"
                className="ns-empty-block__btn"
                onClick={() => void shelf.createNote({ folderId: folder.id })}
              >
                <Plus size={14} strokeWidth={2} />
                <span>{t('notes.shelf.emptyFolderAction')}</span>
              </button>
            </motion.div>
          ) : (
            <div className="ns-card-grid">
              <AnimatePresence mode="popLayout">
                {folderNotes.map((note, idx) => (
                  <NotePreviewCard
                    key={note.id}
                    note={note}
                    folder={folder}
                    accentBorder
                    showFolderPill={false}
                    sharedLayoutId={idx < 3 ? `ns-folder-card-${note.id}` : undefined}
                    index={idx}
                    onOpen={() => shelf.openNote(note.id, folder.id)}
                  />
                ))}
              </AnimatePresence>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ── 视图 A：手账首页（日期大标题 + 极细底线搜索 + 快捷文字动作 + 精装书架 + 最近编辑） ──
  const recentNotes = shelf.visibleSpaceNotes;

  return (
    <div
      className="ns-canvas-scroll"
      onScroll={(e) => shelf.setCanvasScrolled(e.currentTarget.scrollTop > 10)}
      onClick={() => shelf.setPeekFolderId(null)}
    >
      <div className="ns-canvas-inner">
        {/* 日期锚点大标题（星期粗黑 + 月日浅灰） */}
        <header className="ns-hero-date">
          <span className="ns-hero-date__weekday">
            {shelf.space === 'archived' ? t('notes.shelf.archivedSpace') : heroDate.weekday}
          </span>
          <span className="ns-hero-date__day">
            {shelf.space === 'archived'
              ? t('notes.shelf.notesCount', { count: shelf.archivedNotes.length })
              : heroDate.monthDay}
          </span>
        </header>

        {/* 无边框极细底线搜索框 */}
        <div className="ns-search-bar">
          <Search size={15} strokeWidth={1.8} className="ns-search-bar__icon" />
          <input
            ref={searchInputRef}
            type="text"
            className="ns-search-bar__input"
            value={shelf.searchQuery}
            onChange={(e) => shelf.setSearchQuery(e.target.value)}
            placeholder={t('notes.shelf.searchPlaceholder')}
          />
          {shelf.searchQuery ? (
            <button
              type="button"
              className="ns-search-bar__clear"
              onClick={() => {
                shelf.setSearchQuery('');
                searchInputRef.current?.focus();
              }}
              aria-label={t('common.clear')}
            >
              <X size={13} strokeWidth={2} />
            </button>
          ) : (
            <button
              type="button"
              className="ns-search-bar__kbd"
              onClick={() => shelf.setCommandOpen(true)}
              title={t('notes.shelf.openCommandPalette')}
            >
              {mod}O
            </button>
          )}
        </div>

        {/* 纯排版级轻量快捷动作行 */}
        <div className="ns-quick-row">
          <button
            type="button"
            className="ns-quick-link"
            onClick={() => void shelf.openTodaysNote()}
          >
            <span>{t('notes.shelf.todaysNote')}</span>
          </button>
          <button
            type="button"
            className="ns-quick-link"
            onClick={() => void shelf.createNote()}
          >
            <span>{t('notes.shelf.newNote')}</span>
            <kbd>{mod}N</kbd>
          </button>
          <button
            type="button"
            className="ns-quick-link"
            onClick={shelf.openCreateFolderModal}
          >
            <span>{t('notes.shelf.newFolder')}</span>
            <kbd>⇧{mod}N</kbd>
          </button>
        </div>

        {/* 原位实时搜索形变 vs 书架 + 最近编辑 */}
        <AnimatePresence mode="wait">
          {trimmedQuery ? (
            <motion.section
              key="search-view"
              className="ns-section"
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.18, ease: VIEW_EASE }}
            >
              <div className="ns-section__head">
                <h2 className="ns-section__title">{t('notes.shelf.searchResults')}</h2>
                <span className="ns-section__count cn-numeric">{searchResults.length}</span>
              </div>

              {searchResults.length === 0 ? (
                <div className="ns-empty-block">
                  <p>{t('notes.shelf.emptySearch', { q: shelf.searchQuery.trim() })}</p>
                </div>
              ) : (
                <div className="ns-card-grid">
                  {searchResults.map((note, idx) => (
                    <NotePreviewCard
                      key={note.id}
                      note={note}
                      folder={note.folderId ? shelf.folderMap.get(note.folderId) : null}
                      accentBorder
                      showFolderPill
                      index={idx}
                      onOpen={() => shelf.openNote(note.id, note.folderId)}
                    />
                  ))}
                </div>
              )}
            </motion.section>
          ) : (
            <motion.div
              key="home-sections"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16, ease: VIEW_EASE }}
            >
              {shelf.space === 'active' && <NotebookShelf />}

              <section className="ns-section">
                <div className="ns-section__head">
                  <h2 className="ns-section__title">
                    {shelf.space === 'archived'
                      ? t('notes.shelf.archivedSpace')
                      : t('notes.shelf.recentlyEdited')}
                  </h2>
                </div>

                {recentNotes.length === 0 ? (
                  <div className="ns-empty-block">
                    <p>
                      {shelf.space === 'archived'
                        ? t('notes.shelf.emptyArchived')
                        : t('notes.shelf.emptyBody')}
                    </p>
                    {shelf.space === 'active' && (
                      <button
                        type="button"
                        className="ns-empty-block__btn"
                        onClick={() => void shelf.createNote()}
                      >
                        <Plus size={14} strokeWidth={2} />
                        <span>{t('notes.shelf.newNote')}</span>
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="ns-card-grid">
                    <AnimatePresence mode="popLayout">
                      {recentNotes.map((note, idx) => (
                        <NotePreviewCard
                          key={note.id}
                          note={note}
                          folder={note.folderId ? shelf.folderMap.get(note.folderId) : null}
                          showFolderPill
                          index={idx}
                          onOpen={() => shelf.openNote(note.id, note.folderId)}
                        />
                      ))}
                    </AnimatePresence>
                  </div>
                )}
              </section>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  );
}
