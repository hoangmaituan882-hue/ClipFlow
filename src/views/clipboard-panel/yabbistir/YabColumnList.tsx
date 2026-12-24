import { useVirtualizer } from '@tanstack/react-virtual';
import clsx from 'clsx';
import { ArrowUpToLine, Smartphone, X } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';

import type { ClipItem } from '@/lib/types';

import { CommandRowIcon, Keycap, RowIcon } from './YabbistirOverlays';
import { FLUID_SPRING_SNAPPY, prefersReducedMotion, useSpring1D } from './yabSpring';
import {
  classifyItem,
  detectTags,
  highlightMatches,
  shortRelativeTime,
  type YabCommandItem,
  type YabItemKind,
} from './yabTransforms';

const YAB_LIST_PAD_TOP = 2;
const YAB_LIST_PAD_BOTTOM = 18;
const YAB_SECTION_FIRST_H = 21;
const YAB_SECTION_H = 29;
const YAB_ROW_H = 40;
const YAB_STACK_VIRT_THRESHOLD = 24;

export interface YabRow { key: string; item?: ClipItem; command?: YabCommandItem; stackNum?: number }
export interface YabSection { id: string; title: string; rows: YabRow[] }
export interface YabItemMeta { kind: YabItemKind; tags: string[] }
export interface YabStackDrag { index: number; offsetY: number }
export interface YabRowRect { top: number; bottom: number; left: number; right: number; height: number }
export interface YabColumnListHandle {
  getRowRect: (flatIdx: number) => YabRowRect | null;
  scrollToTop: () => void;
  scrollToIndex: (flatIdx: number) => void;
}

export interface YabColumn {
  id: string;
  kind: 'stack' | 'history' | 'type' | 'category';
  groupId?: number;
  typeKind?: YabItemKind;
  title: string;
  dotColor?: string;
  sections: YabSection[];
  rows: YabRow[];
  emptyMessage?: string;
}

export type YabVirtItem =
  | { type: 'section'; key: string; title: string; isFirst: boolean }
  | { type: 'row'; key: string; row: YabRow; flatIdx: number };

export interface YabColumnListProps {
  col: YabColumn;
  colIdx: number;
  isFocused: boolean;
  isLeaving: boolean;
  selIdx: number;
  still: boolean;
  showKeycaps: boolean;
  query: string;
  otpMask: boolean;
  nowMs: number;
  isZh: boolean;
  itemMetaById: Map<number, YabItemMeta>;
  stackDrag: YabStackDrag | null;
  stackCount: number;
  keyboardScrollRef: MutableRefObject<boolean>;
  colHandlesRef: MutableRefObject<Map<string, YabColumnListHandle>>;
  onRowMouseEnter: (colIdx: number, colId: string, flatIdx: number, row: YabRow) => void;
  onRowMouseLeave: () => void;
  onRowClick: (e: React.MouseEvent, colIdx: number, colId: string, flatIdx: number, row: YabRow) => void;
  onRowContextMenu: (e: React.MouseEvent, colIdx: number, colId: string, flatIdx: number) => void;
  onStartStackDrag: (e: React.PointerEvent<HTMLDivElement>, fromIdx: number) => void;
  onMoveStackItemToTop: (idx: number) => void;
  onRemoveStackItem: (idx: number) => void;
}

/** 弹簧驱动的列表滑动选中条：连续按方向键或快扫鼠标时保持当前速度向量，零急停零跳变 */
function FluidSelectionPill({ y, still }: { y: number; still: boolean }) {
  const pillRef = useRef<HTMLDivElement>(null);
  useSpring1D(y, FLUID_SPRING_SNAPPY, !still && !prefersReducedMotion(), (val) => {
    if (pillRef.current) {
      pillRef.current.style.transform = `translate3d(0, ${val.toFixed(2)}px, 0)`;
    }
  });
  return <div ref={pillRef} className="yab-sel-pill" />;
}

function computeStackRowStyle(
  stackDrag: YabStackDrag | null,
  stackIdx: number,
  stackCount: number,
  isDraggingThis: boolean,
): CSSProperties | undefined {
  if (!stackDrag) return undefined;
  if (isDraggingThis) {
    return { transform: `translateY(${stackDrag.offsetY}px) scale(1.015)`, zIndex: 10 };
  }
  const targetIdx = Math.max(0, Math.min(stackCount - 1, stackDrag.index + Math.round(stackDrag.offsetY / YAB_ROW_H)));
  let shiftY = 0;
  if (stackDrag.index < targetIdx && stackIdx > stackDrag.index && stackIdx <= targetIdx) shiftY = -YAB_ROW_H;
  else if (stackDrag.index > targetIdx && stackIdx >= targetIdx && stackIdx < stackDrag.index) shiftY = YAB_ROW_H;
  return { transform: `translateY(${shiftY}px)` };
}

export const YabColumnList = memo(function YabColumnList({
  col,
  colIdx,
  isFocused,
  isLeaving,
  selIdx,
  still,
  showKeycaps,
  query,
  otpMask,
  nowMs,
  isZh,
  itemMetaById,
  stackDrag,
  stackCount,
  keyboardScrollRef,
  colHandlesRef,
  onRowMouseEnter,
  onRowMouseLeave,
  onRowClick,
  onRowContextMenu,
  onStartStackDrag,
  onMoveStackItemToTop,
  onRemoveStackItem,
}: YabColumnListProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLDivElement>(null);

  // 将分节与行展平为统一虚拟列表项，并预计算每行相对 `.yab-col__rows` 的精确累计 Y 偏移
  const { virtItems, flatRowOffsets, flatToVirtIdx } = useMemo(() => {
    const items: YabVirtItem[] = [];
    const offsets: number[] = [];
    const toVirt: number[] = [];
    let y = YAB_LIST_PAD_TOP;
    let flatIdx = 0;

    for (let secIdx = 0; secIdx < col.sections.length; secIdx++) {
      const sec = col.sections[secIdx]!;
      if (sec.title) {
        const isFirst = secIdx === 0;
        items.push({
          type: 'section',
          key: `sec-${sec.id}-${isFirst ? 'first' : 'rest'}`,
          title: sec.title,
          isFirst,
        });
        y += isFirst ? YAB_SECTION_FIRST_H : YAB_SECTION_H;
      }
      for (const row of sec.rows) {
        toVirt.push(items.length);
        offsets.push(y);
        items.push({ type: 'row', key: row.key, row, flatIdx });
        y += YAB_ROW_H;
        flatIdx += 1;
      }
    }

    return { virtItems: items, flatRowOffsets: offsets, flatToVirtIdx: toVirt };
  }, [col.sections]);

  // 粘贴队列 ≤ 24 条时保持非虚拟化，确保现有 transform 拖拽排序与兄弟让位动效 100% 原样生效
  const isVirtualized = !(col.kind === 'stack' && col.rows.length <= YAB_STACK_VIRT_THRESHOLD);

  const getScrollElement = useCallback(() => listRef.current, []);
  const getItemKey = useCallback((index: number) => virtItems[index]?.key ?? index, [virtItems]);
  const estimateSize = useCallback(
    (index: number) => {
      const item = virtItems[index];
      if (!item || item.type === 'row') return YAB_ROW_H;
      return item.isFirst ? YAB_SECTION_FIRST_H : YAB_SECTION_H;
    },
    [virtItems],
  );

  const virtualizer = useVirtualizer({
    count: isVirtualized ? virtItems.length : 0,
    getScrollElement,
    estimateSize,
    getItemKey,
    overscan: 6,
    scrollMargin: YAB_LIST_PAD_TOP,
    scrollPaddingStart: YAB_LIST_PAD_TOP,
    scrollPaddingEnd: YAB_LIST_PAD_BOTTOM,
  });

  const scrollRowIntoView = useCallback(
    (flatIdx: number) => {
      if (col.rows.length === 0) return;
      if (isVirtualized) {
        const virtIdx = flatToVirtIdx[flatIdx];
        if (virtIdx !== undefined) virtualizer.scrollToIndex(virtIdx, { align: 'auto' });
      } else {
        const listEl = listRef.current;
        const rowTop = flatRowOffsets[flatIdx];
        if (listEl && rowTop !== undefined) {
          const rowBottom = rowTop + YAB_ROW_H;
          if (rowTop < listEl.scrollTop + YAB_LIST_PAD_TOP) {
            listEl.scrollTop = Math.max(0, rowTop - YAB_LIST_PAD_TOP);
          } else if (rowBottom > listEl.scrollTop + listEl.clientHeight - YAB_LIST_PAD_BOTTOM) {
            listEl.scrollTop = Math.max(0, rowBottom - listEl.clientHeight + YAB_LIST_PAD_BOTTOM);
          }
        }
      }
    },
    [col.rows.length, isVirtualized, flatToVirtIdx, flatRowOffsets, virtualizer],
  );

  // 暴露给父面板的行矩形查询与滚动句柄（基于 scrollTop + 预计算偏移，无需读取行 DOM）
  const handle = useMemo<YabColumnListHandle>(
    () => ({
      getRowRect: (flatIdx: number) => {
        const listEl = listRef.current;
        const offsetY = flatRowOffsets[flatIdx];
        if (!listEl || offsetY === undefined) return null;
        const lr = listEl.getBoundingClientRect();
        const top = lr.top + offsetY - listEl.scrollTop;
        return {
          top,
          bottom: top + YAB_ROW_H,
          left: lr.left + 8,
          right: lr.left + listEl.clientWidth - 8,
          height: YAB_ROW_H,
        };
      },
      scrollToTop: () => {
        if (listRef.current) listRef.current.scrollTop = 0;
      },
      scrollToIndex: scrollRowIntoView,
    }),
    [flatRowOffsets, scrollRowIntoView],
  );

  useEffect(() => {
    if (isLeaving) return;
    const map = colHandlesRef.current;
    map.set(col.id, handle);
    return () => {
      if (map.get(col.id) === handle) map.delete(col.id);
    };
  }, [isLeaving, col.id, handle, colHandlesRef]);

  // 切换按类型展开的分类列时回到顶部（同步布局阶段避免 1 帧空白闪烁）
  useLayoutEffect(() => {
    if (col.kind === 'type' && listRef.current) listRef.current.scrollTop = 0;
  }, [col.kind, col.typeKind]);

  // 仅当选中行索引变化且为键盘驱动时滚动到可见区
  const prevSelIdxRef = useRef(selIdx);
  useLayoutEffect(() => {
    const prev = prevSelIdxRef.current;
    prevSelIdxRef.current = selIdx;
    if (prev === selIdx || !isFocused || !keyboardScrollRef.current || col.rows.length === 0) return;
    scrollRowIntoView(selIdx);
  }, [selIdx, isFocused, col.rows.length, scrollRowIntoView, keyboardScrollRef]);

  const pillY = col.rows.length > 0 ? (flatRowOffsets[selIdx] ?? null) : null;

  const renderRow = (row: YabRow, flatIdx: number) => {
    const showIdxKey = showKeycaps && flatIdx < 9;
    const isSelected = flatIdx === selIdx;

    if (row.command) {
      const cmd = row.command;
      return (
        <div
          key={row.key}
          className="yab-row"
          aria-selected={isSelected}
          onMouseEnter={() => onRowMouseEnter(colIdx, col.id, flatIdx, row)}
          onMouseLeave={onRowMouseLeave}
          onClick={(e) => onRowClick(e, colIdx, col.id, flatIdx, row)}
          onContextMenu={(e) => onRowContextMenu(e, colIdx, col.id, flatIdx)}
        >
          <span className="yab-row__slot">
            <span className={clsx('yab-row__icon-wrap', showIdxKey && 'yab-row__icon-wrap--hidden')}>
              <CommandRowIcon icon={cmd.icon} />
            </span>
            <span className={clsx('yab-row__idx-wrap', showIdxKey && 'yab-row__idx-wrap--show')}>
              <Keycap label={String(flatIdx + 1)} />
            </span>
          </span>
          <span className="yab-cmd-body">
            <span className="yab-cmd-title">{cmd.title}</span>
            {cmd.hint && (
              <span className={clsx('yab-cmd-inline-hint', cmd.hintIsMono && 'yab-cmd-inline-hint--mono')}>
                {cmd.hint}
              </span>
            )}
          </span>
          <span className="yab-tag-chip">{cmd.extensionName}</span>
        </div>
      );
    }

    const it = row.item!;
    const cachedMeta = itemMetaById.get(it.id);
    const kind = cachedMeta ? cachedMeta.kind : classifyItem(it);
    const tags = cachedMeta ? cachedMeta.tags : detectTags(it);
    const rawTitle =
      kind === 'otp' && otpMask
        ? '••••••'
        : kind === 'image'
          ? it.width && it.height
            ? `${t('yab.kind.image')} ${it.width}×${it.height}`
            : t('yab.kind.image')
          : kind === 'files'
            ? (it.files[0]?.split(/[\\/]/).pop() ?? t('yab.kind.files')) +
              (it.files.length > 1 ? ` +${it.files.length - 1}` : '')
            : (it.preview ?? '').replace(/\s+/g, ' ').trim() || t(`yab.kind.${kind}`);
    const parts = highlightMatches(rawTitle.slice(0, 160), query);
    const isStackRow = row.stackNum !== undefined;
    const stackIdx = isStackRow ? row.stackNum! - 1 : -1;
    const isDraggingThis = isStackRow && stackDrag !== null && stackDrag.index === stackIdx;
    const stackRowStyle = isStackRow
      ? computeStackRowStyle(stackDrag, stackIdx, stackCount, isDraggingThis)
      : undefined;

    return (
      <div
        key={row.key}
        className={clsx(
          'yab-row',
          isStackRow && 'yab-row--stack',
          isDraggingThis && 'yab-row--stack-drag',
          isStackRow && stackDrag !== null && !isDraggingThis && 'yab-row--stack-sibling',
        )}
        style={stackRowStyle}
        aria-selected={isSelected}
        onPointerDown={isStackRow ? (e) => onStartStackDrag(e, stackIdx) : undefined}
        onMouseEnter={() => onRowMouseEnter(colIdx, col.id, flatIdx, row)}
        onMouseLeave={onRowMouseLeave}
        onClick={(e) => onRowClick(e, colIdx, col.id, flatIdx, row)}
        onContextMenu={(e) => onRowContextMenu(e, colIdx, col.id, flatIdx)}
      >
        <span className="yab-row__slot">
          <span className={clsx('yab-row__icon-wrap', showIdxKey && 'yab-row__icon-wrap--hidden')}>
            {isStackRow ? (
              <span className={clsx('yab-stack-num', row.stackNum === 1 && 'yab-stack-num--next')}>
                {row.stackNum}
              </span>
            ) : (
              <RowIcon item={it} />
            )}
          </span>
          <span className={clsx('yab-row__idx-wrap', showIdxKey && 'yab-row__idx-wrap--show')}>
            <Keycap label={String(flatIdx + 1)} />
          </span>
        </span>
        <span className={clsx('yab-row__title', kind === 'code' && 'yab-row__title--mono')}>
          {parts.map((pt, i) =>
            pt.hit ? (
              <mark key={i} className="yab-mark">{pt.text}</mark>
            ) : (
              <span key={i}>{pt.text}</span>
            ),
          )}
        </span>
        {isStackRow ? (
          <span className="yab-row__meta yab-stack-meta">
            <span className="yab-stack-time">
              {tags.map((tag) => (
                <span key={tag} className="yab-tag-chip">{tag}</span>
              ))}
              <span>{shortRelativeTime(it.lastUsedAt, nowMs, isZh)}</span>
            </span>
            {stackDrag === null && (
              <span className="yab-stack-actions">
                {stackIdx > 0 && (
                  <button
                    type="button"
                    className="yab-stack-icon-btn"
                    title={t('yab.stackToTop')}
                    onPointerDown={(e) => e.stopPropagation()}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onMoveStackItemToTop(stackIdx);
                    }}
                  >
                    <ArrowUpToLine size={12} strokeWidth={2} />
                  </button>
                )}
                <button
                  type="button"
                  className="yab-stack-icon-btn yab-stack-icon-btn--danger"
                  title={t('yab.stackRemove')}
                  onPointerDown={(e) => e.stopPropagation()}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemoveStackItem(stackIdx);
                  }}
                >
                  <X size={12} strokeWidth={2} />
                </button>
              </span>
            )}
          </span>
        ) : (
          <span className="yab-row__meta">
            {tags.map((tag) => (
              <span key={tag} className="yab-tag-chip">{tag}</span>
            ))}
            {it.remote && <Smartphone size={11} strokeWidth={1.8} />}
            <span>{shortRelativeTime(it.lastUsedAt, nowMs, isZh)}</span>
          </span>
        )}
      </div>
    );
  };

  let nonVirtCounter = 0;

  return (
    <div ref={listRef} className="yab-col__list">
      <div
        key={col.kind === 'type' ? `rows-${col.typeKind}` : 'rows'}
        className={clsx('yab-col__rows', col.kind === 'type' && 'yab-col__rows--swap')}
      >
        {pillY !== null && !(col.kind === 'stack' && stackDrag !== null) && (
          <FluidSelectionPill y={pillY} still={still} />
        )}
        {isVirtualized ? (
          virtItems.length > 0 && (
            <div style={{ position: 'relative', height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map((vItem) => {
                const item = virtItems[vItem.index];
                if (!item) return null;
                const offsetTop = vItem.start - YAB_LIST_PAD_TOP;
                const posStyle: CSSProperties = {
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  height: vItem.size,
                  transform: `translateY(${offsetTop}px)`,
                };
                if (item.type === 'section') {
                  return (
                    <div
                      key={item.key}
                      className={clsx('yab-section-title', item.isFirst && 'yab-section-title--first')}
                      style={posStyle}
                    >
                      {item.title}
                    </div>
                  );
                }
                const isDraggingThis =
                  item.row.stackNum !== undefined &&
                  stackDrag !== null &&
                  stackDrag.index === item.row.stackNum - 1;
                return (
                  <div key={item.key} style={{ ...posStyle, zIndex: isDraggingThis ? 10 : 1 }}>
                    {renderRow(item.row, item.flatIdx)}
                  </div>
                );
              })}
            </div>
          )
        ) : (
          col.sections.map((sec, secIdx) => (
            <div key={sec.id}>
              {sec.title && (
                <div className={clsx('yab-section-title', secIdx === 0 && 'yab-section-title--first')}>
                  {sec.title}
                </div>
              )}
              {sec.rows.map((row) => renderRow(row, nonVirtCounter++))}
            </div>
          ))
        )}
        {col.emptyMessage && <div className="yab-col__empty">{col.emptyMessage}</div>}
      </div>
    </div>
  );
});
