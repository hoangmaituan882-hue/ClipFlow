import {
  Archive,
  ArrowDownToLine,
  ClipboardCheck,
  Grip,
  Layers,
  Move,
  Palette,
  Pencil,
  Pin,
  Plus,
  Trash2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { CardContentMode, CardDoneOrder } from '../notes/noteTodoBatch';
import type {
  CardCollectorControls,
  CardSizePreset,
  CardStackControls,
} from './NoteCardModeView';

export interface NoteCardContextMenuProps {
  pos: { x: number; y: number };
  pinned: boolean;
  hasSticker: boolean;
  todoTotal: number;
  todoDone: number;
  canUndo: boolean;
  contentMode: CardContentMode;
  doneOrder: CardDoneOrder;
  stackControls?: CardStackControls;
  collectorControls?: CardCollectorControls;
  onOpenAsStack?: () => void;
  onClose: () => void;
  onEnterEdit: () => void;
  onOpenAppearance: () => void;
  onStartStickerEdit: () => void;
  onChangeContentMode: (mode: CardContentMode) => void;
  onChangeDoneOrder: (order: CardDoneOrder) => void;
  onBatchAction: (action: 'completeAll' | 'resetAll' | 'clearDone' | 'undo') => void;
  onResizePreset: (preset: CardSizePreset) => void;
  onTogglePin: () => void;
  onOpenManager: () => void;
  onDockBack: () => void;
  onArchive: () => void;
  onDelete: () => void;
}

export function NoteCardContextMenu({
  pos,
  pinned,
  hasSticker,
  todoTotal,
  todoDone,
  canUndo,
  contentMode,
  doneOrder,
  stackControls,
  collectorControls,
  onOpenAsStack,
  onClose,
  onEnterEdit,
  onOpenAppearance,
  onStartStickerEdit,
  onChangeContentMode,
  onChangeDoneOrder,
  onBatchAction,
  onResizePreset,
  onTogglePin,
  onOpenManager,
  onDockBack,
  onArchive,
  onDelete,
}: NoteCardContextMenuProps) {
  const { t } = useTranslation();

  const run = (fn: () => void) => () => {
    onClose();
    fn();
  };

  return (
    <div
      className="hmn-card-mode__menu"
      style={{ left: pos.x, top: pos.y }}
      role="menu"
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(onEnterEdit)}>
        <span>{t('notes.cardMode.edit')}</span>
        <Pencil size={12} />
      </button>
      <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(onOpenAppearance)}>
        <span>{t('notes.appearance.title')}</span>
        <Palette size={12} />
      </button>
      {hasSticker && (
        <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(onStartStickerEdit)}>
          <span>{t('notes.sticker.dragAdjust')}</span>
          <Move size={12} />
        </button>
      )}
      {todoTotal > 0 && (
        <>
          <div className="hmn-card-mode__menu-sep" />
          <button
            type="button"
            className="hmn-card-mode__menu-item"
            role="menuitem"
            onClick={run(() => {
              const order: CardContentMode[] = ['full', 'todos', 'next'];
              onChangeContentMode(order[(order.indexOf(contentMode) + 1) % order.length] ?? 'full');
            })}
          >
            <span>{t('notes.cardMode.viewMode')}</span>
            <span>{t(`notes.cardMode.views.${contentMode}`)}</span>
          </button>
          <button
            type="button"
            className="hmn-card-mode__menu-item"
            role="menuitem"
            onClick={run(() => {
              const order: CardDoneOrder[] = ['keep', 'bottom', 'collapse'];
              onChangeDoneOrder(order[(order.indexOf(doneOrder) + 1) % order.length] ?? 'keep');
            })}
          >
            <span>{t('notes.cardMode.doneOrder')}</span>
            <span>{t(`notes.cardMode.orders.${doneOrder}`)}</span>
          </button>
          <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(() => onBatchAction('completeAll'))}>
            <span>{t('notes.cardMode.completeAll')}</span>
          </button>
          <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(() => onBatchAction('resetAll'))}>
            <span>{t('notes.cardMode.resetAll')}</span>
          </button>
          {todoDone > 0 && (
            <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(() => onBatchAction('clearDone'))}>
              <span>{t('notes.cardMode.clearDone')}</span>
            </button>
          )}
          {canUndo && (
            <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(() => onBatchAction('undo'))}>
              <span>{t('notes.cardMode.undo')}</span>
            </button>
          )}
        </>
      )}
      <div className="hmn-card-mode__menu-sep" />
      <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(() => onResizePreset('square'))}>
        <span>{t('notes.cardMode.sizeSquare')}</span>
        <span>220×220</span>
      </button>
      <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(() => onResizePreset('wide'))}>
        <span>{t('notes.cardMode.sizeWide')}</span>
        <span>360×180</span>
      </button>
      <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(() => onResizePreset('tall'))}>
        <span>{t('notes.cardMode.sizeTall')}</span>
        <span>300×390</span>
      </button>
      <div className="hmn-card-mode__menu-sep" />
      {collectorControls && (
        <>
          {collectorControls.isCurrent ? (
            <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(collectorControls.onStop)}>
              <span>{t('notes.collector.stop')}</span>
              <ClipboardCheck size={12} />
            </button>
          ) : (
            <>
              <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(() => collectorControls.onStart('todo'))}>
                <span>{t('notes.collector.startTodo')}</span>
                <ClipboardCheck size={12} />
              </button>
              <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(() => collectorControls.onStart('quote'))}>
                <span>{t('notes.collector.startQuote')}</span>
              </button>
              <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(() => collectorControls.onStart('paragraph'))}>
                <span>{t('notes.collector.startParagraph')}</span>
              </button>
            </>
          )}
          <div className="hmn-card-mode__menu-sep" />
        </>
      )}
      {stackControls ? (
        <>
          <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(stackControls.onAddNote)}>
            <span>{t('notes.stack.addNote')}</span>
            <Plus size={12} />
          </button>
          <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(stackControls.onCloseStack)}>
            <span>{t('notes.stack.closeStack')}</span>
            <Layers size={12} />
          </button>
          <div className="hmn-card-mode__menu-sep" />
        </>
      ) : (
        onOpenAsStack && (
          <>
            <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(onOpenAsStack)}>
              <span>{t('notes.stack.createFromCard')}</span>
              <Layers size={12} />
            </button>
            <div className="hmn-card-mode__menu-sep" />
          </>
        )
      )}
      <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(onTogglePin)}>
        <span>{pinned ? t('notes.unpin') : t('notes.pin')}</span>
        <Pin size={12} />
      </button>
      <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(onOpenManager)}>
        <span>{t('notes.allNotes')}</span>
        <Grip size={12} />
      </button>
      <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(onDockBack)}>
        <span>{t('notes.cardMode.dockBack')}</span>
        <ArrowDownToLine size={12} />
      </button>
      <button type="button" className="hmn-card-mode__menu-item" role="menuitem" onClick={run(onArchive)}>
        <span>{t('notes.archive')}</span>
        <Archive size={12} />
      </button>
      <button type="button" className="hmn-card-mode__menu-item is-danger" role="menuitem" onClick={run(onDelete)}>
        <span>{t('notes.delete')}</span>
        <Trash2 size={12} />
      </button>
    </div>
  );
}
