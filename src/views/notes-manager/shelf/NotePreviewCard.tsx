// 书架首页 / 文件夹网格 / 实时搜索通用便签卡片：
// - 暖白纸卡 + 所属笔记本细色边（色彩记忆线）+ 左下角淡色所属胶囊与时间；
// - 正文支持真实待办复选框直接勾选（不误跳编辑页），带图片/语音微角标；
// - 悬停右上角轻浮「贴到桌面」「归档」微按钮；支持按住直接拖到笔记本封面归档。

import { motion } from 'framer-motion';
import { Archive, ArchiveRestore, Check, ExternalLink, Eye, Image as ImageIcon, Mic } from 'lucide-react';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import type { NoteFolder, NoteItem } from '@/lib/types';
import { splitNoteBodyAndAudio } from '@/views/notes/noteAudio';
import { splitNoteBodyAndImages } from '@/views/notes/noteImages';
import { formatRelativeCompact } from '@/views/notes/noteTheme';

import { swatchOfFolder } from './folderTheme';
import { useNotesShelf } from './useNotesShelfState';

const TODO_LINE_RE = /^\s*[-*+]\s+\[([ xX])\]\s?(.*)$/;
const BULLET_LINE_RE = /^\s*[-*+]\s+(.*)$/;
const HEADING_LINE_RE = /^#{1,3}\s+(.*)$/;

interface PreviewLine {
  lineIndex: number;
  kind: 'todo' | 'bullet' | 'text';
  checked?: boolean;
  text: string;
}

function parsePreviewLines(body: string): {
  lines: PreviewLine[];
  imageCount: number;
  audioCount: number;
} {
  const { bodyWithoutAudio: noAudio, audios } = splitNoteBodyAndAudio(body);
  const { textBody: plain, images } = splitNoteBodyAndImages(noAudio);
  const rawLines = plain.split('\n');
  const out: PreviewLine[] = [];

  for (let i = 0; i < rawLines.length && out.length < 4; i++) {
    const raw = rawLines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const todoM = raw.match(TODO_LINE_RE);
    if (todoM) {
      out.push({
        lineIndex: i,
        kind: 'todo',
        checked: todoM[1] === 'x' || todoM[1] === 'X',
        text: todoM[2]!.trim(),
      });
      continue;
    }
    const bulletM = raw.match(BULLET_LINE_RE);
    if (bulletM) {
      out.push({ lineIndex: i, kind: 'bullet', text: bulletM[1]!.trim() });
      continue;
    }
    const headM = trimmed.match(HEADING_LINE_RE);
    out.push({
      lineIndex: i,
      kind: 'text',
      text: (headM ? headM[1]! : trimmed).replace(/\*\*|__|~~|`/g, ''),
    });
  }
  return { lines: out, imageCount: images.length, audioCount: audios.length };
}

interface NotePreviewCardProps {
  note: NoteItem;
  folder?: NoteFolder | null;
  /** 文件夹详情页或搜索页使用 2.5px 醒目文件夹色彩记忆外框（复刻视频 1 00:05 & 00:09） */
  accentBorder?: boolean;
  /** 是否在左下角显示所属笔记本微胶囊 */
  showFolderPill?: boolean;
  /** 书架原位展开托盘中的迷你活页纸卡态 */
  mini?: boolean;
  /** 供 Stage 2 抽屉迷你卡 ↔ Stage 3 文件夹详情卡片做同元素飞跃形变的共享 layoutId */
  sharedLayoutId?: string;
  index?: number;
  onOpen: () => void;
}

export function NotePreviewCard({
  note,
  folder,
  accentBorder = false,
  showFolderPill = true,
  mini = false,
  sharedLayoutId,
  index = 0,
  onOpen,
}: NotePreviewCardProps) {
  const { t, i18n } = useTranslation();
  const shelf = useNotesShelf();
  const isZh = i18n.language.startsWith('zh');

  const parsed = useMemo(() => parsePreviewLines(note.body), [note.body]);
  const swatch = folder ? swatchOfFolder(folder.color) : null;
  const title = note.title.trim() || t('notes.shelf.untitled');
  const timeText = formatRelativeCompact(note.updatedAt, isZh);

  // stagger 仅作用于前 8 张，后续同步进场（遵循 2h 动效规范）
  const staggerDelay = Math.min(index, 7) * 0.028;

  const cardStyle = swatch
    ? ({
        '--ns-card-border-light': swatch.cardBorder,
        '--ns-card-border-dark': swatch.cardBorderDark,
        '--ns-pill-bg-light': swatch.pillBg,
        '--ns-pill-bg-dark': swatch.pillBgDark,
        '--ns-pill-ink': swatch.accent,
      } as React.CSSProperties)
    : undefined;

  return (
    <motion.article
      layoutId={sharedLayoutId}
      layout="position"
      initial={sharedLayoutId ? false : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={{
        opacity: { duration: 0.16, delay: sharedLayoutId ? 0 : staggerDelay },
        y: { type: 'spring', stiffness: 460, damping: 34, delay: sharedLayoutId ? 0 : staggerDelay },
        layout: { type: 'spring', stiffness: 390, damping: 32, mass: 0.86 },
      }}
      className={`ns-card${mini ? ' is-mini' : ''}${swatch && accentBorder ? ' is-accent-border' : ''}`}
      style={cardStyle}
      role="button"
      tabIndex={0}
      onClick={(e) => {
        e.stopPropagation();
        if (e.ctrlKey || e.metaKey) {
          shelf.openNoteInTab(note.id);
          return;
        }
        onOpen();
      }}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          e.stopPropagation();
          shelf.openNoteInTab(note.id);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest('button')) return;
        shelf.beginStackedDrag([note.id], e.clientX, e.clientY);
      }}
    >
      {/* 悬停轻浮操作角标（平时完全隐身） */}
      {!mini && (
        <div className="ns-card__hover-actions" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="ns-card__act-btn"
            title={t('notes.shelf.quickPeek')}
            aria-label={t('notes.shelf.quickPeek')}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              shelf.openPeekNote(note.id, { x: rect.left - 120, y: rect.bottom + 8 });
            }}
          >
            <Eye size={12} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="ns-card__act-btn"
            title={t('notes.shelf.popOutDesktop')}
            aria-label={t('notes.shelf.popOutDesktop')}
            onClick={() => void shelf.popOutToDesktop(note.id)}
          >
            <ExternalLink size={12} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="ns-card__act-btn"
            title={note.status === 'archived' ? t('notes.unarchive') : t('notes.archive')}
            aria-label={note.status === 'archived' ? t('notes.unarchive') : t('notes.archive')}
            onClick={() => void shelf.archiveNotes([note.id], note.status !== 'archived')}
          >
            {note.status === 'archived' ? (
              <ArchiveRestore size={12} strokeWidth={2} />
            ) : (
              <Archive size={12} strokeWidth={2} />
            )}
          </button>
        </div>
      )}

      <h3 className="ns-card__title">{title}</h3>

      <div className="ns-card__body">
        {parsed.lines.length === 0 ? (
          <p className="ns-card__empty">{t('notes.shelf.emptyBody')}</p>
        ) : (
          parsed.lines.slice(0, mini ? 3 : 4).map((line) => {
            if (line.kind === 'todo') {
              return (
                <div
                  key={line.lineIndex}
                  className={`ns-card__todo${line.checked ? ' is-done' : ''}`}
                >
                  <button
                    type="button"
                    className={`ns-card__cb${line.checked ? ' is-checked' : ''}`}
                    aria-label={line.text || 'todo'}
                    onClick={(e) => {
                      e.stopPropagation();
                      void shelf.toggleCardTodo(note, line.lineIndex);
                    }}
                  >
                    {line.checked && <Check size={9} strokeWidth={3} />}
                  </button>
                  <span className="ns-card__todo-text">{line.text}</span>
                </div>
              );
            }
            if (line.kind === 'bullet') {
              return (
                <div key={line.lineIndex} className="ns-card__bullet">
                  <span className="ns-card__bullet-dot">•</span>
                  <span className="ns-card__line-text">{line.text}</span>
                </div>
              );
            }
            return (
              <p key={line.lineIndex} className="ns-card__line">
                {line.text}
              </p>
            );
          })
        )}
      </div>

      <footer className="ns-card__foot">
        {showFolderPill && folder && !mini && (
          <span className="ns-card__folder-pill">{folder.name}</span>
        )}
        <span className="ns-card__time">{timeText}</span>
        {(parsed.imageCount > 0 || parsed.audioCount > 0) && (
          <span className="ns-card__media">
            {parsed.imageCount > 0 && (
              <span className="ns-card__media-tag">
                <ImageIcon size={10} strokeWidth={2} />
                {parsed.imageCount > 1 ? parsed.imageCount : ''}
              </span>
            )}
            {parsed.audioCount > 0 && (
              <span className="ns-card__media-tag">
                <Mic size={10} strokeWidth={2} />
                {parsed.audioCount > 1 ? parsed.audioCount : ''}
              </span>
            )}
          </span>
        )}
      </footer>
    </motion.article>
  );
}
