// 精装笔记本实体书架（1:1 复刻视频 1 三段式渐进展开 + 方案 2 开箱即美观）：
// Stage 1（Hover）：封面沿左侧书脊微张，右侧露出 2 层米白内页纸边；
// Stage 2（单击）：原位横向撑开预览托盘（最多 3 张迷你卡 + 圆形 → 全部 N 篇），相邻笔记本弹簧挤开；
// Stage 3（点 → 全部 / 双击封面）：通过 layoutId 共享元素将同一本封面飞到详情页左上角当 Hero 徽章！

import { AnimatePresence, motion } from 'framer-motion';
import { ArrowRight, Pencil, Plus, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { NoteFolder } from '@/lib/types';

import { swatchOfFolder } from './folderTheme';
import { NotePreviewCard } from './NotePreviewCard';
import { useNotesShelf } from './useNotesShelfState';

const SHELF_SPRING = { type: 'spring' as const, stiffness: 390, damping: 32, mass: 0.88 };

/** 供书架与文件夹详情 Hero 复用的实体精装笔记本封面 */
export function GlossyNotebookCover({
  folder,
  count,
  hero = false,
  peeking = false,
  dragOver = false,
  onClick,
  onDoubleClick,
  onEdit,
}: {
  folder: NoteFolder;
  count: number;
  hero?: boolean;
  peeking?: boolean;
  dragOver?: boolean;
  onClick?: () => void;
  onDoubleClick?: () => void;
  onEdit?: () => void;
}) {
  const { t } = useTranslation();
  const swatch = swatchOfFolder(folder.color);

  return (
    <motion.div
      layoutId={`ns-book-${folder.id}`}
      layout="position"
      transition={SHELF_SPRING}
      className={`ns-book${hero ? ' is-hero' : ''}${peeking ? ' is-peeking' : ''}${dragOver ? ' is-drag-over' : ''}`}
      data-drop-folder={folder.id}
      style={
        {
          '--ns-book-bg-light': swatch.coverBg,
          '--ns-book-bg-dark': swatch.coverBgDark,
          '--ns-book-ink-light': swatch.coverInk,
          '--ns-book-ink-dark': swatch.coverInkDark,
          '--ns-book-shadow': swatch.shadow,
        } as React.CSSProperties
      }
      role={hero ? undefined : 'button'}
      tabIndex={hero ? undefined : 0}
      onClick={(e) => {
        if (hero) return;
        e.stopPropagation();
        onClick?.();
      }}
      onDoubleClick={(e) => {
        if (hero) return;
        e.stopPropagation();
        onDoubleClick?.();
      }}
      onKeyDown={(e) => {
        if (hero) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick?.();
        }
      }}
    >
      {/* 悬停 / 拖入接住 / 文件夹详情 Hero 态时右侧露出的米白内页纸层（带淡印刷行纹） */}
      <span className="ns-book__pages ns-book__pages--back" aria-hidden="true" />
      <span className="ns-book__pages ns-book__pages--front" aria-hidden="true">
        <span className="ns-book__page-lines" />
      </span>

      {/* 漆面硬壳封面主体（左侧书脊压痕 + 顶部玻璃反光） */}
      <div className="ns-book__cover">
        <span className="ns-book__spine" aria-hidden="true" />
        <span className="ns-book__sheen" aria-hidden="true" />

        {!hero && onEdit && (
          <button
            type="button"
            className="ns-book__edit-btn"
            title={t('notes.shelf.renameFolder')}
            aria-label={t('notes.shelf.renameFolder')}
            onClick={(e) => {
              e.stopPropagation();
              onEdit();
            }}
          >
            <Pencil size={11} strokeWidth={2.2} />
          </button>
        )}

        <div className="ns-book__info">
          <div className="ns-book__name">{folder.name}</div>
          <div className="ns-book__count cn-numeric">
            {t('notes.shelf.notesCount', { count })}
          </div>
        </div>
      </div>
    </motion.div>
  );
}

export function NotebookShelf() {
  const { t } = useTranslation();
  const shelf = useNotesShelf();
  const slotRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [draggingBookId, setDraggingBookId] = useState<string | null>(null);
  const [dragOverBookId, setDragOverBookId] = useState<string | null>(null);

  // Stage 2 原位拉开预览托盘时，自动平滑滚入可视区，避免贴近右边界时被半截裁切
  useEffect(() => {
    if (!shelf.peekFolderId) return;
    const id = shelf.peekFolderId;
    const timer = window.setTimeout(() => {
      slotRefs.current[id]?.scrollIntoView({
        behavior: 'smooth',
        inline: 'nearest',
        block: 'nearest',
      });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [shelf.peekFolderId]);

  if (shelf.folders.length === 0) {
    // 方案 2（开箱即美观）：虚线新建本 + 一键创建常用笔记本胶囊，不擅自写入假数据
    return (
      <section className="ns-section">
        <div className="ns-section__head">
          <h2 className="ns-section__title">{t('notes.shelf.folders')}</h2>
        </div>
        <div className="ns-shelf-empty">
          <button
            type="button"
            className="ns-book-dashed"
            onClick={shelf.openCreateFolderModal}
          >
            <Plus size={18} strokeWidth={2} />
            <span>{t('notes.shelf.newFolder')}</span>
          </button>

          <div className="ns-shelf-starter">
            <p className="ns-shelf-starter__hint">{t('notes.shelf.starterHint')}</p>
            <button
              type="button"
              className="ns-shelf-starter__btn"
              onClick={() => void shelf.createStarterFolders()}
            >
              <Sparkles size={13} strokeWidth={2} />
              <span>{t('notes.shelf.starterAction')}</span>
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="ns-section">
      <div className="ns-section__head">
        <h2 className="ns-section__title">{t('notes.shelf.folders')}</h2>
      </div>

      <div className="ns-shelf-row">
        {shelf.folders.map((folder) => {
          const folderNotes = shelf.notesByFolder.get(folder.id) ?? [];
          const isPeeking = shelf.peekFolderId === folder.id;
          const isDragOver = shelf.dragState?.hoverFolderId === folder.id;
          const previewNotes = folderNotes.slice(0, 3);
          const swatch = swatchOfFolder(folder.color);

          return (
            <motion.div
              key={folder.id}
              ref={(el) => {
                slotRefs.current[folder.id] = el;
              }}
              layout
              transition={SHELF_SPRING}
              className={`ns-shelf-slot${isPeeking ? ' is-peeking' : ''}${dragOverBookId === folder.id && draggingBookId !== folder.id ? ' is-book-drop' : ''}`}
            >
              <div
                draggable
                onDragStart={(e) => {
                  if (shelf.dragState?.active) return;
                  setDraggingBookId(folder.id);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/x-clipflow-folder', folder.id);
                }}
                onDragOver={(e) => {
                  if (!draggingBookId || draggingBookId === folder.id) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  setDragOverBookId(folder.id);
                }}
                onDragLeave={() => {
                  if (dragOverBookId === folder.id) setDragOverBookId(null);
                }}
                onDrop={(e) => {
                  if (!draggingBookId || draggingBookId === folder.id) return;
                  e.preventDefault();
                  const ids = shelf.folders.map((f) => f.id);
                  const from = ids.indexOf(draggingBookId);
                  const to = ids.indexOf(folder.id);
                  if (from >= 0 && to >= 0 && from !== to) {
                    const [moved] = ids.splice(from, 1);
                    ids.splice(to, 0, moved!);
                    void shelf.reorderFolders(ids);
                  }
                  setDraggingBookId(null);
                  setDragOverBookId(null);
                }}
                onDragEnd={() => {
                  setDraggingBookId(null);
                  setDragOverBookId(null);
                }}
              >
                <GlossyNotebookCover
                  folder={folder}
                  count={folderNotes.length}
                  peeking={isPeeking}
                  dragOver={isDragOver}
                  onClick={() => {
                    shelf.setPeekFolderId(isPeeking ? null : folder.id);
                  }}
                  onDoubleClick={() => shelf.openFolder(folder.id)}
                  onEdit={() => shelf.openEditFolderModal(folder)}
                />
              </div>

              {/* Stage 2：单击后活页卡片从微开的书皮里水平扇出（每张迷你卡带 sharedLayoutId，点 → All 无缝飞跃变大卡！） */}
              <AnimatePresence initial={false}>
                {isPeeking && (
                  <motion.div
                    className="ns-peek-tray"
                    initial={{ opacity: 0, width: 0 }}
                    animate={{ opacity: 1, width: 'auto' }}
                    exit={{ opacity: 0, width: 0 }}
                    transition={SHELF_SPRING}
                    style={
                      {
                        '--ns-peek-accent': swatch.accent,
                      } as React.CSSProperties
                    }
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="ns-peek-tray__inner">
                      {previewNotes.length === 0 ? (
                        <button
                          type="button"
                          className="ns-peek-empty-btn"
                          onClick={() => void shelf.createNote({ folderId: folder.id })}
                        >
                          <Plus size={14} strokeWidth={2} />
                          <span>{t('notes.shelf.emptyFolderAction')}</span>
                        </button>
                      ) : (
                        previewNotes.map((note, idx) => (
                          <NotePreviewCard
                            key={note.id}
                            note={note}
                            folder={folder}
                            mini
                            accentBorder={false}
                            showFolderPill={false}
                            sharedLayoutId={`ns-folder-card-${note.id}`}
                            index={idx}
                            onOpen={() => shelf.openNote(note.id, folder.id)}
                          />
                        ))
                      )}

                      <button
                        type="button"
                        className="ns-peek-all-btn"
                        onClick={() => shelf.openFolder(folder.id)}
                      >
                        <span className="ns-peek-all-btn__circle">
                          <ArrowRight size={14} strokeWidth={2.1} />
                        </span>
                        <span className="ns-peek-all-btn__label cn-numeric">
                          {t('notes.shelf.allCount', { count: folderNotes.length })}
                        </span>
                      </button>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </motion.div>
          );
        })}

        {/* 末尾轻巧的虚线新建本按钮 */}
        <motion.button
          layout
          transition={SHELF_SPRING}
          type="button"
          className="ns-book-add-mini"
          title={t('notes.shelf.newFolder')}
          aria-label={t('notes.shelf.newFolder')}
          onClick={shelf.openCreateFolderModal}
        >
          <Plus size={18} strokeWidth={1.8} />
        </motion.button>
      </div>
    </section>
  );
}
