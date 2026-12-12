// 1:1 复刻 yabbistir 内联毛玻璃分类编辑器（CategoryEditorView.swift，Ctrl+E）：
// 支持行内改名、6 色莫兰迪色盘、指针拖拽排序、条目计数、常驻(Always) / 按需(On select)分段开关、新建(Ctrl+N)与删除。

import clsx from 'clsx';
import { GripVertical, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { ClipGroup } from '@/lib/types';

import { Keycap, Keycaps, MOD_KEY } from './YabbistirOverlays';
import type { FluidPresenceState } from './yabSpring';
import {
  YAB_CATEGORY_COLORS_DARK,
  YAB_CATEGORY_COLORS_LIGHT,
  yabCategoryDotColor,
} from './yabTransforms';

const ROW_STEP = 46;

export function CategoryEditorView({
  groups,
  alwaysIds,
  selectedId,
  dark,
  presence = 'open',
  containerWidth,
  containerHeight,
  onSelect,
  onRename,
  onSetColor,
  onToggleAlways,
  onReorder,
  onDelete,
  onCreate,
  onClose,
}: {
  groups: ClipGroup[];
  alwaysIds: number[];
  selectedId: number | null;
  dark: boolean;
  presence?: FluidPresenceState;
  containerWidth: number;
  containerHeight: number;
  onSelect: (id: number) => void;
  onRename: (id: number, name: string) => Promise<void> | void;
  onSetColor: (id: number, color: string) => Promise<void> | void;
  onToggleAlways: (id: number, always: boolean) => void;
  onReorder: (fromIndex: number, toIndex: number) => void;
  onDelete: (id: number) => Promise<void> | void;
  onCreate: () => Promise<void> | void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [paletteFor, setPaletteFor] = useState<number | null>(null);
  const [draggingId, setDraggingId] = useState<number | null>(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);
  const dragStartRef = useRef<{ id: number; index: number; startY: number } | null>(null);
  const alwaysSet = new Set(alwaysIds);
  const palette = dark ? YAB_CATEGORY_COLORS_DARK : YAB_CATEGORY_COLORS_LIGHT;

  const editorW = Math.min(432, Math.max(336, containerWidth - 16));
  const listMaxH = Math.max(120, containerHeight - 196);

  const draggingIndex = draggingId !== null ? groups.findIndex((g) => g.id === draggingId) : -1;
  const targetIndex =
    draggingIndex >= 0
      ? Math.max(0, Math.min(groups.length - 1, draggingIndex + Math.round(dragOffsetY / ROW_STEP)))
      : -1;

  const offsetFor = (index: number): number => {
    if (draggingIndex < 0) return 0;
    if (index === draggingIndex) return dragOffsetY;
    if (draggingIndex < targetIndex && index > draggingIndex && index <= targetIndex) return -ROW_STEP;
    if (draggingIndex > targetIndex && index < draggingIndex && index >= targetIndex) return ROW_STEP;
    return 0;
  };

  useEffect(() => {
    if (draggingId === null) return;
    const onMove = (e: PointerEvent) => {
      if (!dragStartRef.current) return;
      setDragOffsetY(e.clientY - dragStartRef.current.startY);
    };
    const onUp = (e: PointerEvent) => {
      const start = dragStartRef.current;
      dragStartRef.current = null;
      setDraggingId(null);
      setDragOffsetY(0);
      if (!start) return;
      const dy = e.clientY - start.startY;
      const to = Math.max(0, Math.min(groups.length - 1, start.index + Math.round(dy / ROW_STEP)));
      if (to !== start.index) onReorder(start.index, to);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [draggingId, groups.length, onReorder]);

  return (
    <div
      className="yab-overlay yab-overlay--editor"
      data-state={presence}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="yab-menu-surface yab-editor-surface" style={{ width: editorW }}>
        <div className="yab-editor__header">
          <div className="yab-editor__titles">
            <div className="yab-editor__title">{t('yab.editorTitle')}</div>
            <div className="yab-editor__subtitle">{t('yab.editorSubtitle')}</div>
          </div>
          <button
            type="button"
            className="yab-editor__close"
            aria-label={t('yab.previewClose')}
            onClick={onClose}
          >
            <X size={12} strokeWidth={2.3} />
          </button>
        </div>

        <div className="yab-menu-scroll yab-editor__list" style={{ maxHeight: listMaxH }}>
          {groups.length === 0 ? (
            <div className="yab-col__empty" style={{ padding: '22px 14px' }}>
              {t('yab.editorEmpty')}
            </div>
          ) : (
            groups.map((g, idx) => {
              const isSelected = g.id === selectedId;
              const isAlways = alwaysSet.has(g.id);
              const isDragging = g.id === draggingId;
              const dotColor = yabCategoryDotColor(g.color, idx, dark);
              return (
                <EditorRow
                  key={g.id}
                  group={g}
                  dotColor={dotColor}
                  palette={palette}
                  isSelected={isSelected}
                  isAlways={isAlways}
                  isDragging={isDragging}
                  paletteOpen={paletteFor === g.id}
                  offsetY={offsetFor(idx)}
                  onSelect={() => onSelect(g.id)}
                  onTogglePalette={() => setPaletteFor((cur) => (cur === g.id ? null : g.id))}
                  onPickColor={(c) => {
                    void onSetColor(g.id, c);
                    setPaletteFor(null);
                  }}
                  onRename={(name) => void onRename(g.id, name)}
                  onToggleAlways={(val) => onToggleAlways(g.id, val)}
                  onDelete={() => void onDelete(g.id)}
                  onStartDrag={(startY) => {
                    setPaletteFor(null);
                    dragStartRef.current = { id: g.id, index: idx, startY };
                    setDraggingId(g.id);
                    setDragOffsetY(0);
                  }}
                />
              );
            })
          )}
        </div>

        <div className="yab-editor__footer">
          <button
            type="button"
            className="yab-editor__new-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void onCreate()}
          >
            <Plus size={12} strokeWidth={2.3} />
            <span>{t('yab.editorNew')}</span>
          </button>
          <span className="yab-editor__note">{t('yab.editorNote')}</span>
        </div>

        <div className="yab-editor__hints">
          <span className="yab-hint-item">
            <Keycaps keys={['↑', '↓']} />
            <span>{t('yab.editorHintSelect')}</span>
          </span>
          <span className="yab-hint-item">
            <Keycap label="⇥" />
            <span>{t('yab.editorHintVis')}</span>
          </span>
          <span className="yab-hint-item">
            <Keycaps keys={[MOD_KEY, 'N']} />
            <span>{t('yab.editorNewShort')}</span>
          </span>
          <span className="yab-hint-item">
            <Keycap label="Esc" />
            <span>{t('yab.previewClose')}</span>
          </span>
        </div>
      </div>
    </div>
  );
}

function EditorRow({
  group,
  dotColor,
  palette,
  isSelected,
  isAlways,
  isDragging,
  paletteOpen,
  offsetY,
  onSelect,
  onTogglePalette,
  onPickColor,
  onRename,
  onToggleAlways,
  onDelete,
  onStartDrag,
}: {
  group: ClipGroup;
  dotColor: string;
  palette: string[];
  isSelected: boolean;
  isAlways: boolean;
  isDragging: boolean;
  paletteOpen: boolean;
  offsetY: number;
  onSelect: () => void;
  onTogglePalette: () => void;
  onPickColor: (color: string) => void;
  onRename: (name: string) => void;
  onToggleAlways: (always: boolean) => void;
  onDelete: () => void;
  onStartDrag: (startY: number) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(group.name);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDraft(group.name);
  }, [group.name]);

  useEffect(() => {
    if (isSelected && document.activeElement !== inputRef.current) {
      inputRef.current?.focus();
    }
  }, [isSelected]);

  const commit = () => {
    const trimmed = draft.trim();
    if (!trimmed) {
      setDraft(group.name);
      return;
    }
    if (trimmed !== group.name) onRename(trimmed);
  };

  return (
    <div
      className={clsx(
        'yab-editor-row',
        isSelected && 'yab-editor-row--sel',
        isDragging && 'yab-editor-row--drag',
      )}
      style={{
        transform: `translate3d(0, ${offsetY}px, 0)${isDragging ? ' scale(1.015)' : ''}`,
        zIndex: isDragging ? 10 : paletteOpen ? 8 : 1,
      }}
      onClick={onSelect}
    >
      <span
        className="yab-editor-row__grip"
        onPointerDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onStartDrag(e.clientY);
        }}
      >
        <GripVertical size={13} strokeWidth={1.8} />
      </span>

      <div className="yab-editor-row__color-wrap">
        <button
          type="button"
          className="yab-editor-row__color-well"
          aria-label={t('yab.editorColor')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            onTogglePalette();
          }}
        >
          <span className="yab-editor-row__color-dot" style={{ background: dotColor }} />
        </button>
        {paletteOpen && (
          <div className="yab-menu-surface yab-editor-palette" onClick={(e) => e.stopPropagation()}>
            {palette.map((c) => {
              const active = c.toLowerCase() === dotColor.toLowerCase();
              return (
                <button
                  key={c}
                  type="button"
                  className={clsx('yab-editor-palette__swatch', active && 'yab-editor-palette__swatch--on')}
                  style={{ background: c }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onPickColor(c)}
                />
              );
            })}
          </div>
        )}
      </div>

      <input
        ref={inputRef}
        className="yab-editor-row__input"
        value={draft}
        spellCheck={false}
        onFocus={onSelect}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            e.stopPropagation();
            commit();
            inputRef.current?.blur();
          }
        }}
      />

      <span className="yab-editor-row__count">{group.count}</span>

      <div className="yab-editor-seg" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className={clsx('yab-editor-seg__btn', isAlways && 'yab-editor-seg__btn--on')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onToggleAlways(true)}
        >
          {t('yab.editorAlways')}
        </button>
        <button
          type="button"
          className={clsx('yab-editor-seg__btn', !isAlways && 'yab-editor-seg__btn--on')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onToggleAlways(false)}
        >
          {t('yab.editorOnSelect')}
        </button>
      </div>

      <button
        type="button"
        className="yab-editor-row__del"
        aria-label={t('yab.actDelete')}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.stopPropagation();
          onDelete();
        }}
      >
        <Trash2 size={12.5} strokeWidth={1.8} />
      </button>
    </div>
  );
}
