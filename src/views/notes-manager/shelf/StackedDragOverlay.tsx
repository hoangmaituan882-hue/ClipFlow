// 物理叠牌拖拽浮层（1:1 复刻视频 2 的 00:02–00:09）：
// 多选拖起时，卡片自然收拢成略微倾斜（-4deg）的 3 层叠纸卡 + 绿色 `+`（或计数）角标；
// 悬停在折叠文件夹或书架笔记本上时，光标下方柔和弹出纯白气泡「移动到 xxx」。

import { Plus } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useNotesShelf } from './useNotesShelfState';

export function StackedDragOverlay() {
  const { t } = useTranslation();
  const { dragState } = useNotesShelf();

  if (!dragState || !dragState.active || typeof document === 'undefined') {
    return null;
  }

  const count = dragState.noteIds.length;
  const primaryTitle = dragState.titles[0] ?? t('notes.shelf.untitled');
  const layerCount = Math.min(3, count);
  const dx = dragState.x - dragState.startX;
  // 随水平拖曳速度微倾，保持自然纸张惯性（-6deg..+4deg）
  const tilt = Math.max(-6, Math.min(4, -3.5 + dx * 0.008));

  const moveLabel =
    dragState.hoverFolderId === '__unfiled__'
      ? t('notes.shelf.moveToUnfiled')
      : dragState.hoverFolderName
        ? t('notes.shelf.moveTo', { name: dragState.hoverFolderName })
        : null;

  return createPortal(
    <div
      className="ns-drag-deck-portal"
      aria-hidden="true"
      style={{
        transform: `translate3d(${Math.round(dragState.x - 28)}px, ${Math.round(dragState.y - 18)}px, 0)`,
      }}
    >
      <div
        className="ns-drag-deck"
        style={{ transform: `rotate(${tilt.toFixed(2)}deg)` }}
      >
        {layerCount >= 3 && <div className="ns-drag-deck__card ns-drag-deck__card--back2" />}
        {layerCount >= 2 && <div className="ns-drag-deck__card ns-drag-deck__card--back1" />}
        <div className="ns-drag-deck__card ns-drag-deck__card--front">
          <span className="ns-drag-deck__title">{primaryTitle}</span>
          <span className="ns-drag-deck__badge">
            {count > 1 ? (
              <span className="ns-drag-deck__count">{count}</span>
            ) : (
              <Plus size={12} strokeWidth={2.8} />
            )}
          </span>
        </div>
      </div>

      {moveLabel && <div className="ns-drag-deck__pill">{moveLabel}</div>}
    </div>,
    document.body,
  );
}
