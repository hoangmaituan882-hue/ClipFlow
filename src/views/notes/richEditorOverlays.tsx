// NoteRichEditor 浮层交互组件集合：选区气泡、幽灵联想、时间块微操作条、拖拽预览、`/` 命令菜单与原生链接弹窗。

import {
  CheckSquare,
  Clock,
  GripVertical,
  Heading1,
  Heading2,
  Heading3,
  Image as ImageIcon,
  Link2,
  List,
  Mic,
  Minus,
  Timer,
} from 'lucide-react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import type {
  BlockDragVisualState,
  FloatingBarState,
  GhostState,
  HoveredBlockGrip,
  LinkModalDraft,
  RichBlockType,
  RichFormatCommand,
  SlashCommandId,
  SlashState,
  TriggerHoverBarState,
} from './richEditorCodec';

export interface SlashCommandDef {
  id: SlashCommandId;
  labelKey: string;
  descKey: string;
  keywords: string[];
  icon: typeof CheckSquare;
  shortcut?: string;
}

export const SLASH_CMD_RE = /(?:^|[\s\u00A0])(\/([^\s/]{0,20}))$/;

export const SLASH_COMMANDS: SlashCommandDef[] = [
  { id: 'todo', labelKey: 'notes.slash.todo', descKey: 'notes.slash.todoDesc', keywords: ['todo', 'task', 'check', '待办', '任务', '清单', 'db'], icon: CheckSquare, shortcut: '[ ]' },
  { id: 'reminder', labelKey: 'notes.slash.reminder', descKey: 'notes.slash.reminderDesc', keywords: ['time', 'remind', 'alarm', 'clock', 'at', '提醒', '定时', '倒计时', '闹钟', '@'], icon: Clock, shortcut: '@' },
  { id: 'pomodoro', labelKey: 'notes.slash.pomodoro', descKey: 'notes.slash.pomodoroDesc', keywords: ['pomodoro', 'focus', 'timer', '25', '番茄', '专注', '计时'], icon: Timer, shortcut: '25m' },
  { id: 'image', labelKey: 'notes.slash.image', descKey: 'notes.slash.imageDesc', keywords: ['image', 'img', 'photo', 'pic', '图片', '照片', '插图'], icon: ImageIcon },
  { id: 'voice', labelKey: 'notes.slash.voice', descKey: 'notes.slash.voiceDesc', keywords: ['voice', 'audio', 'mic', 'record', '语音', '录音', '转录'], icon: Mic },
  { id: 'h1', labelKey: 'notes.slash.heading1', descKey: 'notes.slash.heading1Desc', keywords: ['h1', 'heading1', 'title', '大标题', '标题1', 'bt1'], icon: Heading1, shortcut: '#' },
  { id: 'h2', labelKey: 'notes.slash.heading2', descKey: 'notes.slash.heading2Desc', keywords: ['h2', 'heading2', '中标题', '标题2', 'bt2'], icon: Heading2, shortcut: '##' },
  { id: 'h3', labelKey: 'notes.slash.heading3', descKey: 'notes.slash.heading3Desc', keywords: ['h3', 'heading3', '小标题', '标题3', 'bt3'], icon: Heading3, shortcut: '###' },
  { id: 'bullet', labelKey: 'notes.slash.bullet', descKey: 'notes.slash.bulletDesc', keywords: ['bullet', 'list', 'ul', '列表', '无序'], icon: List, shortcut: '-' },
  { id: 'link', labelKey: 'notes.slash.link', descKey: 'notes.slash.linkDesc', keywords: ['link', 'url', 'href', '链接', '网址'], icon: Link2 },
  { id: 'divider', labelKey: 'notes.slash.divider', descKey: 'notes.slash.dividerDesc', keywords: ['divider', 'hr', 'line', '分割', '分隔线'], icon: Minus, shortcut: '---' },
];

export function FloatingFormatBar({
  toolbarRef,
  bar,
  modKey,
  onSetBlockType,
  onToggleFormat,
  onOpenLinkDialog,
}: {
  toolbarRef: React.RefObject<HTMLDivElement>;
  bar: FloatingBarState;
  modKey: string;
  onSetBlockType: (block: RichBlockType) => void;
  onToggleFormat: (cmd: RichFormatCommand) => void;
  onOpenLinkDialog: () => void;
}) {
  const { t } = useTranslation();
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={t('notes.formatToolbar')}
      className={`hmn-rt-bar${bar.visible ? ' is-open' : ''}${bar.below ? ' is-below' : ''}`}
      style={{ left: bar.left, top: bar.top }}
      {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
      onMouseDown={(e) => e.preventDefault()}
    >
      <div role="group" aria-label={t('notes.headingGroup')} className="hmn-rt-bar__group">
        {(['h1', 'h2', 'h3'] as const).map((h) => (
          <button
            key={h}
            type="button"
            className="hmn-rt-bar__btn hmn-rt-bar__btn--h"
            aria-label={h.toUpperCase()}
            aria-pressed={bar.blockType === h}
            data-tip={h.toUpperCase()}
            data-tip-side="top"
            onClick={() => onSetBlockType(h)}
          >
            {h.toUpperCase()}
          </button>
        ))}
      </div>
      <span role="separator" aria-orientation="vertical" className="hmn-rt-bar__sep" />
      <div role="group" aria-label={t('notes.formatToolbar')} className="hmn-rt-bar__group">
        <button
          type="button"
          className="hmn-rt-bar__btn hmn-rt-bar__btn--b"
          aria-label={t('notes.formatBold')}
          aria-pressed={bar.bold}
          data-tip={`${t('notes.formatBold')} (${modKey}B)`}
          data-tip-side="top"
          onClick={() => onToggleFormat('bold')}
        >
          B
        </button>
        <button
          type="button"
          className="hmn-rt-bar__btn hmn-rt-bar__btn--i"
          aria-label={t('notes.formatItalic')}
          aria-pressed={bar.italic}
          data-tip={`${t('notes.formatItalic')} (${modKey}I)`}
          data-tip-side="top"
          onClick={() => onToggleFormat('italic')}
        >
          I
        </button>
        <button
          type="button"
          className="hmn-rt-bar__btn hmn-rt-bar__btn--u"
          aria-label={t('notes.formatUnderline')}
          aria-pressed={bar.underline}
          data-tip={`${t('notes.formatUnderline')} (${modKey}U)`}
          data-tip-side="top"
          onClick={() => onToggleFormat('underline')}
        >
          U
        </button>
      </div>
      <span role="separator" aria-orientation="vertical" className="hmn-rt-bar__sep" />
      <button
        type="button"
        className="hmn-rt-bar__btn"
        aria-label={t('notes.addLink')}
        aria-pressed={bar.hasLink}
        data-tip={`${t('notes.addLink')} (${modKey}K)`}
        data-tip-side="top"
        onClick={onOpenLinkDialog}
      >
        <Link2 size={13.5} strokeWidth={2.1} aria-hidden="true" />
      </button>
    </div>,
    document.body,
  );
}

export function GhostSuggestionOverlay({
  ghost,
  fontFamily,
  fontSize,
  fontWeight,
}: {
  ghost: GhostState;
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
}) {
  const active = ghost.visible ? ghost.suggestions[ghost.index] : undefined;
  if (!active) return null;
  return (
    <span
      key={ghost.swapGen}
      className={`hmn-rt-ghost${ghost.floating ? ' is-floating' : ''}${ghost.above ? ' is-above' : ''}`}
      aria-hidden="true"
      style={{
        left: ghost.left,
        top: ghost.top,
        fontFamily,
        fontSize: ghost.floating ? Math.max(12, fontSize - 2) : fontSize,
        fontWeight,
      }}
    >
      {ghost.floating ? (
        <span className="hmn-rt-ghost__replace">{active.fullToken}</span>
      ) : active.replaceWholeFragment ? (
        <span className="hmn-rt-ghost__replace"> → {active.fullToken}</span>
      ) : (
        <span className="hmn-rt-ghost__suffix">{active.ghostSuffix}</span>
      )}
      <span className="hmn-rt-ghost__hint">· {active.hint}</span>
      {ghost.suggestions.length > 1 && <span className="hmn-rt-ghost__key">Tab</span>}
    </span>
  );
}

export function TriggerHoverBar({
  trigBar,
  onClearTimers,
  onScheduleClose,
  onTogglePause,
  onConvertToTodo,
  onComplete,
  onEditInPlace,
}: {
  trigBar: TriggerHoverBarState;
  onClearTimers: () => void;
  onScheduleClose: () => void;
  onTogglePause: (id: string, paused: boolean) => void;
  onConvertToTodo: (tokenKey: string) => void;
  onComplete: (tokenKey: string, triggerId: string) => void;
  onEditInPlace: (tokenKey: string) => void;
}) {
  return (
    <div
      className={`hmn-rt-trig-bar hmn-rt-trig-bar--${trigBar.align}${trigBar.below ? ' is-below' : ''}`}
      style={{ left: trigBar.left, top: trigBar.top }}
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={onClearTimers}
      onMouseLeave={onScheduleClose}
    >
      {(trigBar.trigger.kind === 'countdown' || trigBar.trigger.kind === 'pomodoro') &&
        trigBar.trigger.status !== 'done' &&
        trigBar.trigger.status !== 'fired' && (
          <button
            type="button"
            className="hmn-rt-trig-bar__btn"
            onClick={() => onTogglePause(trigBar.trigger.id, trigBar.trigger.paused)}
          >
            {trigBar.trigger.paused ? '继续' : '暂停'}
          </button>
        )}
      {!trigBar.isTodoLine ? (
        <button
          type="button"
          className="hmn-rt-trig-bar__btn is-accent"
          onClick={() => onConvertToTodo(trigBar.tokenKey)}
        >
          转为待办
        </button>
      ) : trigBar.trigger.status !== 'done' ? (
        <button
          type="button"
          className="hmn-rt-trig-bar__btn is-accent"
          onClick={() => onComplete(trigBar.tokenKey, trigBar.trigger.id)}
        >
          完成
        </button>
      ) : null}
      <button
        type="button"
        className="hmn-rt-trig-bar__btn"
        onClick={() => onEditInPlace(trigBar.tokenKey)}
      >
        编辑
      </button>
    </div>
  );
}

export function BlockDragOverlays({
  blockGrip,
  dragVis,
  fontFamily,
  fontSize,
  fontWeight,
  onGripPointerDown,
}: {
  blockGrip: HoveredBlockGrip | null;
  dragVis: BlockDragVisualState;
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  onGripPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => void;
}) {
  return (
    <>
      {blockGrip && !dragVis.active && (
        <button
          type="button"
          className="hmn-rt-block-grip"
          aria-label="拖动调整顺序"
          data-tip="拖动排序"
          style={{ top: blockGrip.top + Math.min(4, Math.max(0, (blockGrip.height - 20) / 2)) }}
          onPointerDown={onGripPointerDown}
        >
          <GripVertical size={12} strokeWidth={2} aria-hidden="true" />
        </button>
      )}

      {dragVis.active && (
        <>
          <span
            className={`hmn-rt-drag-ghost${dragVis.todoDone ? ' is-done' : ''}`}
            aria-hidden="true"
            style={
              {
                left: dragVis.ghostX,
                top: dragVis.ghostY,
                fontFamily,
                fontSize,
                fontWeight,
                '--drag-tilt': `${dragVis.tiltDeg}deg`,
              } as React.CSSProperties
            }
          >
            {dragVis.kind === 'todo' && (
              <span
                className={`hmn-rt-cb hmn-rt-cb--ghost${dragVis.todoDone ? ' is-done' : ''}`}
              />
            )}
            {dragVis.kind === 'bullet' && <span className="hmn-rt-drag-ghost__dot">•</span>}
            <span className="hmn-rt-drag-ghost__text">{dragVis.label}</span>
          </span>
          {dragVis.dropLine && (
            <span
              className="hmn-rt-drop-line"
              aria-hidden="true"
              style={{
                left: dragVis.dropLine.left,
                top: dragVis.dropLine.top,
                width: dragVis.dropLine.width,
              }}
            />
          )}
          {dragVis.inlineSlot && (
            <span
              className="hmn-rt-inline-drop-slot"
              aria-hidden="true"
              style={{
                left: dragVis.inlineSlot.left,
                top: dragVis.inlineSlot.top,
                height: dragVis.inlineSlot.height,
              }}
            >
              <span className="hmn-rt-inline-drop-slot__cb" />
              <span className="hmn-rt-inline-drop-slot__bar" />
            </span>
          )}
          {dragVis.caret && (
            <span
              className="hmn-rt-drop-caret"
              aria-hidden="true"
              style={{
                left: dragVis.caret.left,
                top: dragVis.caret.top,
                height: dragVis.caret.height,
              }}
            />
          )}
        </>
      )}
    </>
  );
}

export function SlashCommandMenu({
  slashMenuRef,
  slash,
  filtered,
  onHoverIndex,
  onSelect,
}: {
  slashMenuRef: React.RefObject<HTMLDivElement>;
  slash: SlashState;
  filtered: SlashCommandDef[];
  onHoverIndex: (idx: number) => void;
  onSelect: (id: SlashCommandId) => void;
}) {
  const { t } = useTranslation();
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={slashMenuRef}
      className={`hmn-slash-menu${slash.above ? ' is-above' : ''}`}
      role="listbox"
      style={{ left: slash.left, top: slash.top }}
      onMouseDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {filtered.length === 0 ? (
        <div className="hmn-slash-menu__empty">{t('notes.slash.empty')}</div>
      ) : (
        filtered.map((cmd, idx) => {
          const Icon = cmd.icon;
          const active = idx === slash.index;
          return (
            <button
              key={cmd.id}
              type="button"
              role="option"
              aria-selected={active}
              className={`hmn-slash-menu__item${active ? ' is-active' : ''}`}
              onMouseEnter={() => onHoverIndex(idx)}
              onClick={() => onSelect(cmd.id)}
            >
              <span className="hmn-slash-menu__icon">
                <Icon size={14} strokeWidth={1.8} />
              </span>
              <span className="hmn-slash-menu__meta">
                <span className="hmn-slash-menu__label">{t(cmd.labelKey)}</span>
                <span className="hmn-slash-menu__desc">{t(cmd.descKey)}</span>
              </span>
              {cmd.shortcut && <span className="hmn-slash-menu__key">{cmd.shortcut}</span>}
            </button>
          );
        })
      )}
    </div>,
    document.body,
  );
}

export function LinkInsertDialog({
  linkDialogRef,
  linkInputRef,
  linkTitleId,
  linkModal,
  onChangeUrl,
  onClose,
  onCommit,
}: {
  linkDialogRef: React.RefObject<HTMLDialogElement>;
  linkInputRef: React.RefObject<HTMLInputElement>;
  linkTitleId: string;
  linkModal: LinkModalDraft;
  onChangeUrl: (url: string) => void;
  onClose: () => void;
  onCommit: () => void;
}) {
  const { t } = useTranslation();
  return (
    <dialog
      ref={linkDialogRef}
      className="hmn-link-dialog"
      aria-labelledby={linkTitleId}
      {...({ closedby: 'any' } as Record<string, string>)}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === linkDialogRef.current) {
          onClose();
        }
      }}
    >
      <form
        className="hmn-link-dialog__form"
        onSubmit={(e) => {
          e.preventDefault();
          onCommit();
        }}
      >
        <h1 id={linkTitleId} className="hmn-link-dialog__title">
          {linkModal.selectedText
            ? t('notes.linkTitle', { text: linkModal.selectedText })
            : t('notes.addLink')}
        </h1>
        <p className="hmn-link-dialog__sub">{t('notes.linkPrompt')}</p>
        <input
          ref={linkInputRef}
          type="url"
          className="hmn-link-dialog__input"
          value={linkModal.url}
          placeholder="https://example.com"
          onChange={(e) => onChangeUrl(e.target.value)}
        />
        <div className="hmn-link-dialog__actions">
          <button
            type="button"
            className="hmn-link-dialog__btn hmn-link-dialog__btn--cancel"
            onClick={onClose}
          >
            {t('common.cancel')}
          </button>
          <button type="submit" className="hmn-link-dialog__btn hmn-link-dialog__btn--primary">
            {t('notes.addLink')}
          </button>
        </div>
      </form>
    </dialog>
  );
}
