// 桌面便签纸卡 / 待办清单卡的独立浮层菜单构造器：
// 走独立 `popmenu` 浮窗在卡片窗口外部弹出，彻底杜绝 220×220 / 360×180 小方贴裁切底部「收回 / 归档 / 删除」。

import type { TFunction } from 'i18next';

import type { NativeItem } from '@/ui/nativeMenu';

import type { CardContentMode, CardDoneOrder } from '../notes/noteTodoBatch';
import type {
  CardCollectorControls,
  CardSizePreset,
  CardStackControls,
} from './NoteCardModeView';

export interface CardMenuContext {
  t: TFunction;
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

/** 纸卡尺寸快捷菜单（点击顶栏尺寸图标时只弹精简 3 项，直达不干扰） */
export function buildCardSizeMenuItems(
  t: TFunction,
  onResizePreset: (preset: CardSizePreset) => void,
): NativeItem[] {
  return [
    {
      label: t('notes.cardMode.sizeSquare'),
      shortcut: '220×220',
      popIcon: 'originalSize',
      onSelect: () => onResizePreset('square'),
    },
    {
      label: t('notes.cardMode.sizeWide'),
      shortcut: '360×180',
      popIcon: 'originalSize',
      onSelect: () => onResizePreset('wide'),
    },
    {
      label: t('notes.cardMode.sizeTall'),
      shortcut: '300×390',
      popIcon: 'originalSize',
      onSelect: () => onResizePreset('tall'),
    },
  ];
}

/** 纸卡完整右键 / 更多操作菜单（低频分组收纳为可就地展开的子菜单，根菜单保持紧凑利落、绝不遮挡） */
export function buildCardMoreMenuItems(ctx: CardMenuContext): NativeItem[] {
  const { t } = ctx;
  const items: NativeItem[] = [
    {
      label: t('notes.cardMode.edit'),
      popIcon: 'edit',
      onSelect: ctx.onEnterEdit,
    },
    {
      label: t('notes.appearance.title'),
      popIcon: 'palette',
      onSelect: ctx.onOpenAppearance,
    },
  ];

  if (ctx.hasSticker) {
    items.push({
      label: t('notes.sticker.dragAdjust'),
      popIcon: 'move',
      onSelect: ctx.onStartStickerEdit,
    });
  }

  if (ctx.todoTotal > 0) {
    const viewOrder: CardContentMode[] = ['checklist', 'full', 'todos', 'next'];
    const doneOrderList: CardDoneOrder[] = ['keep', 'bottom', 'collapse'];
    const todoSub: NativeItem[] = [
      ...viewOrder.map((mode) => ({
        label: t(`notes.cardMode.views.${mode}`),
        checked: ctx.contentMode === mode,
        onSelect: () => ctx.onChangeContentMode(mode),
      })),
      { separator: true },
      ...doneOrderList.map((order) => ({
        label: `${t('notes.cardMode.doneOrder')} · ${t(`notes.cardMode.orders.${order}`)}`,
        checked: ctx.doneOrder === order,
        onSelect: () => ctx.onChangeDoneOrder(order),
      })),
      { separator: true },
      {
        label: t('notes.cardMode.completeAll'),
        onSelect: () => ctx.onBatchAction('completeAll'),
      },
      {
        label: t('notes.cardMode.resetAll'),
        onSelect: () => ctx.onBatchAction('resetAll'),
      },
    ];
    if (ctx.todoDone > 0) {
      todoSub.push({
        label: t('notes.cardMode.clearDone'),
        onSelect: () => ctx.onBatchAction('clearDone'),
      });
    }
    if (ctx.canUndo) {
      todoSub.push({
        label: t('notes.cardMode.undo'),
        onSelect: () => ctx.onBatchAction('undo'),
      });
    }
    items.push({
      label: `${t('notes.cardMode.viewMode')} (${t(`notes.cardMode.views.${ctx.contentMode}`)})`,
      popIcon: 'listChecks',
      submenu: todoSub,
    });
  }

  items.push({
    label: t('notes.cardMode.size'),
    popIcon: 'originalSize',
    submenu: buildCardSizeMenuItems(t, ctx.onResizePreset),
  });

  if (ctx.collectorControls) {
    const cc = ctx.collectorControls;
    if (cc.isCurrent) {
      items.push({
        label: t('notes.collector.stop'),
        popIcon: 'clipboardCheck',
        onSelect: cc.onStop,
      });
    } else {
      items.push({
        label: t('notes.collector.startTodo'),
        popIcon: 'clipboardCheck',
        submenu: [
          { label: t('notes.collector.startTodo'), onSelect: () => cc.onStart('todo') },
          { label: t('notes.collector.startQuote'), onSelect: () => cc.onStart('quote') },
          { label: t('notes.collector.startParagraph'), onSelect: () => cc.onStart('paragraph') },
        ],
      });
    }
  }

  if (ctx.stackControls) {
    items.push(
      { separator: true },
      {
        label: t('notes.stack.addNote'),
        popIcon: 'plus',
        onSelect: ctx.stackControls.onAddNote,
      },
      {
        label: t('notes.stack.closeStack'),
        popIcon: 'layers',
        onSelect: ctx.stackControls.onCloseStack,
      },
    );
  } else if (ctx.onOpenAsStack) {
    items.push({
      label: t('notes.stack.createFromCard'),
      popIcon: 'layers',
      onSelect: ctx.onOpenAsStack,
    });
  }

  items.push(
    { separator: true },
    {
      label: ctx.pinned ? t('notes.unpin') : t('notes.pin'),
      popIcon: 'pinTop',
      checked: ctx.pinned,
      onSelect: ctx.onTogglePin,
    },
    {
      label: t('notes.allNotes'),
      popIcon: 'grid',
      onSelect: ctx.onOpenManager,
    },
    {
      label: t('notes.cardMode.dockBack'),
      popIcon: 'dockBack',
      onSelect: ctx.onDockBack,
    },
    {
      label: t('notes.archive'),
      popIcon: 'archive',
      onSelect: ctx.onArchive,
    },
    { separator: true },
    {
      label: t('notes.delete'),
      popIcon: 'trash',
      danger: true,
      onSelect: ctx.onDelete,
    },
  );

  return items;
}
