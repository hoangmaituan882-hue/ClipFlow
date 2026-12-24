// 识字记录：所有识字结果都在这里，可搜索、重新打开、删除。

import { useVirtualizer } from '@tanstack/react-virtual';
import { Copy, ScanText, Trash2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatDateTime } from '@/lib/format';
import { capture, ocr } from '@/lib/ipc';
import { captureFlipRects, playFlipRects, useMotionStore } from '@/lib/motion';
import { assetUrl, modKey } from '@/lib/platform';
import { useOcrHistory } from '@/lib/queries';
import type { OcrRecordSummary } from '@/lib/types';
import { EmptyState, SearchField, Spinner } from '@/ui/controls';
import { FloatingContextMenu, confirmDialog, notify, type MenuItemSpec } from '@/ui/overlays';
import { useCardDrag, useKeyHeld, useMultiPick } from '@/views/clipboard-panel/cardGestures';
import { ghostItem, PickBar, PickCheck, usePickKeys } from '@/views/clipboard-panel/PickBar';

export function OcrHistoryPage() {
  const { t } = useTranslation();
  const [keyword, setKeyword] = useState('');
  const [debounced, setDebounced] = useState('');
  const [ctxMenu, setCtxMenu] = useState<{ record: OcrRecordSummary; x: number; y: number } | null>(null);

  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(keyword.trim()), 250);
    return () => window.clearTimeout(id);
  }, [keyword]);

  const query = useOcrHistory(debounced);
  const items = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
  const total = query.data?.pages[0]?.total ?? 0;

  // 多选（按住 Ctrl 点选 / 框选）、复制、拖出窗口粘贴，和剪贴板一样（见 cardGestures）
  const bodyRef = useRef<HTMLDivElement>(null);
  const { picked, toggle: togglePick, clear: clearPicks } = useMultiPick(bodyRef, true);

  const virt = useVirtualizer({
    count: items.length,
    getScrollElement: () => bodyRef.current,
    estimateSize: () => 104,
    getItemKey: (index) => items[index]?.id ?? index,
    overscan: 6,
  });

  // 首屏卡片完成入场或发生首次滚动后标记为 settled，避免虚拟滚动复用挂载时重播入场延迟
  const [settled, setSettled] = useState(false);
  const hasItems = items.length > 0;
  useEffect(() => {
    if (settled || !hasItems) return;
    const id = window.setTimeout(() => setSettled(true), 320);
    const el = bodyRef.current;
    const onScroll = () => setSettled(true);
    el?.addEventListener('scroll', onScroll, { passive: true, once: true });
    return () => {
      window.clearTimeout(id);
      el?.removeEventListener('scroll', onScroll);
    };
  }, [settled, hasItems]);

  const vItems = virt.getVirtualItems();
  const lastVirtualIndex = vItems[vItems.length - 1]?.index ?? -1;
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query;
  useEffect(() => {
    if (
      items.length > 0 &&
      lastVirtualIndex >= items.length - 6 &&
      hasNextPage &&
      !isFetchingNextPage &&
      !isFetchNextPageError
    ) {
      void fetchNextPage();
    }
  }, [lastVirtualIndex, items.length, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);

  // 仅在记录 ID 列表发生真实增删变更时播放 FLIP（滚动与虚拟窗口移动不触发）
  const itemIdsKey = useMemo(() => items.map((r) => r.id).join(','), [items]);
  const prevRectsRef = useRef<Map<string, DOMRect>>(new Map());
  const prevScrollTopRef = useRef(0);
  const prevIdsKeyRef = useRef('');

  useLayoutEffect(() => {
    prevRectsRef.current = new Map();
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [debounced]);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (
      prevIdsKeyRef.current !== '' &&
      prevIdsKeyRef.current !== itemIdsKey &&
      prevRectsRef.current.size > 0 &&
      Math.abs(el.scrollTop - prevScrollTopRef.current) < 1
    ) {
      const { config, playbackRate } = useMotionStore.getState();
      playFlipRects(el, prevRectsRef.current, {
        duration: Math.round((config.listDuration * config.listSpeed) / playbackRate),
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      });
    }
    prevIdsKeyRef.current = itemIdsKey;
    prevScrollTopRef.current = el.scrollTop;
    prevRectsRef.current = captureFlipRects(el);
  }, [itemIdsKey]);

  const ctrlHeld = useKeyHeld('Control');
  const pickMode = ctrlHeld || picked.size > 0;
  useEffect(() => clearPicks(), [debounced, clearPicks]);
  const pickedInOrder = () => items.filter((r) => picked.has(r.id)).map((r) => r.id);
  const copyPicked = () => {
    const ids = pickedInOrder();
    if (ids.length)
      void ocr
        .copyMany(ids)
        .then(() => notify.success(t('clip.copiedMany', { count: ids.length })))
        .catch(notify.error);
  };
  usePickKeys(picked.size, copyPicked, clearPicks);
  const { dragging, onPointerDown } = useCardDrag({
    idsFor: (id) => (picked.has(id) ? pickedInOrder() : [id]),
    itemsFor: (ids) =>
      ids.flatMap((id) => {
        const r = items.find((x) => x.id === id);
        return r ? [ghostItem({ id: r.id, type: 'text', preview: r.preview, charCount: r.charCount, lastUsedAt: r.createdAt })] : [];
      }),
    onDropOutside: (ids) => void ocr.dropPaste(ids).catch(notify.error),
  });
  const draggingIds = new Set(dragging ?? []);

  const ctxMenuItems = useMemo<MenuItemSpec[]>(() => {
    if (!ctxMenu) return [];
    const r = ctxMenu.record;
    return [
      { label: t('ocrHistory.open'), icon: ScanText, onSelect: () => void ocr.openRecord(r.id).catch(notify.error) },
      {
        label: t('ocrHistory.copy'),
        icon: Copy,
        onSelect: () =>
          void capture
            .writeText(r.preview)
            .then(() => notify.success(t('ocr.copied')))
            .catch(notify.error),
      },
      { separator: true },
      {
        label: t('common.delete'),
        icon: Trash2,
        danger: true,
        onSelect: () =>
          void confirmDialog({ title: t('ocrHistory.deleteTitle'), confirmLabel: t('common.delete'), danger: true }).then((ok) => {
            if (ok) {
              const el = bodyRef.current;
              if (el) {
                prevScrollTopRef.current = el.scrollTop;
                prevRectsRef.current = captureFlipRects(el);
              }
              void ocr.deleteRecord(r.id).catch(notify.error);
            }
          }),
      },
    ];
  }, [ctxMenu, t]);

  return (
    <section className="page">
      <div className="page__head">
        <div>
          <h1 className="page__title">{t('nav.ocr')}</h1>
          <div className="page__sub">{t('ocrHistory.count', { count: total })}</div>
        </div>
        <PickBar count={picked.size} onCopy={copyPicked} onClear={clearPicks} />
        <span className="page__spacer" />
        <SearchField value={keyword} onChange={setKeyword} placeholder={t('ocrHistory.search')} style={{ width: 240 }} />
      </div>
      <div ref={bodyRef} className="page__body page__body--pickable" data-settled={settled ? '1' : undefined}>
        {query.isLoading ? (
          <div className="load-more">
            <Spinner size={20} />
          </div>
        ) : items.length === 0 ? (
          <EmptyState icon={ScanText} title={debounced ? t('ocrHistory.noMatch') : t('ocrHistory.empty')} description={debounced ? undefined : t('ocrHistory.emptyDesc')} />
        ) : (
          <div className="ocr-list" data-marquee-origin style={{ height: virt.getTotalSize(), position: 'relative', display: 'block' }}>
            {vItems.map((v) => {
              const r = items[v.index];
              if (!r) return null;
              const thumbSrc = r.thumbPath ?? r.imagePath;
              return (
                <div
                  key={r.id}
                  data-index={v.index}
                  ref={virt.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${v.start}px)`,
                    paddingBottom: 8,
                  }}
                >
                  <div
                    className="ocr-item"
                    data-flip-key={String(r.id)}
                    data-clip-id={r.id}
                    data-picked={picked.has(r.id)}
                    data-dragging={draggingIds.has(r.id)}
                    style={{ '--list-i': v.index < 8 ? v.index : 0 } as React.CSSProperties}
                    onClick={(e) => !modKey(e) && void ocr.openRecord(r.id).catch(notify.error)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setCtxMenu({ record: r, x: e.clientX, y: e.clientY });
                    }}
                    onPointerDown={(e) => onPointerDown(e, r.id)}
                  >
                    {pickMode && <PickCheck checked={picked.has(r.id)} onToggle={() => togglePick(r.id)} />}
                    <div className="ocr-item__thumb">{thumbSrc && <img src={assetUrl(thumbSrc)} alt="" loading="lazy" decoding="async" />}</div>
                    <div className="ocr-item__main">
                      <div className="ocr-item__text">{r.preview || t('ocr.nothing')}</div>
                      <div className="ocr-item__meta">
                        {formatDateTime(r.createdAt)} · {r.engine} · {t('ocrHistory.chars', { count: r.charCount })}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div className="load-more">
          {query.isFetchingNextPage && <Spinner size={16} />}
        </div>
      </div>
      <FloatingContextMenu
        open={ctxMenu !== null}
        position={ctxMenu ? { x: ctxMenu.x, y: ctxMenu.y } : null}
        items={ctxMenuItems}
        onOpenChange={(open) => {
          if (!open) setCtxMenu(null);
        }}
      />
    </section>
  );
}
