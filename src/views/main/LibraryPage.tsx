// 截图库：每次截图都会存一份，按日期分组浏览；双击用编辑器打开。

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Copy, Download, FolderOpen, Images, Pause, PenLine, Pin, ScanText, Star, Trash2 } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { dayGroup, dayGroupKey, formatBytes, formatDateTime } from '@/lib/format';
import { editor, library } from '@/lib/ipc';
import { captureFlipRects, playFlipRects, useMotionStore } from '@/lib/motion';
import { assetUrl, modKey } from '@/lib/platform';
import { useShots } from '@/lib/queries';
import { useSettings, useSettingsStore } from '@/lib/settings';
import type { LibraryOcrStatus, Settings, Shot } from '@/lib/types';
import { Button, EmptyState, SearchField, Spinner } from '@/ui/controls';
import { FloatingContextMenu, confirmDialog, notify, type MenuItemSpec } from '@/ui/overlays';
import { useCardDrag, useKeyHeld, useMultiPick } from '@/views/clipboard-panel/cardGestures';
import { ghostItem, PickBar, PickCheck, usePickKeys } from '@/views/clipboard-panel/PickBar';

import { LibraryGroupOcrPill } from './LibraryGroupOcrPill';

type Filter = 'all' | 'favorite' | 'longshot' | 'gif';
const IDLE_OCR_DELAYS = [60, 120, 180, 300] as const;

type LibraryCtxMenu =
  | { kind: 'shot'; shot: Shot; x: number; y: number }
  | { kind: 'ocr'; groupKey: string; x: number; y: number };

/** 与 main.css `.lib-grid` (`minmax(196px, 1fr)`, `gap: var(--cn-space-4)` = 16px) 对齐 */
const LIB_MIN_COL = 196;
const LIB_GAP = 16;
const LIB_GROUP_GAP = 24;
const LIB_HEADER_H = 32;
const LIB_META_H = 32;

type LibRow =
  | { kind: 'header'; key: string; groupKey: string; title: string; pendingIds: number[] }
  | { kind: 'row'; key: string; items: Shot[]; startIdx: number; isLastInGroup: boolean };

export function LibraryPage() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const settings = useSettings();
  const [keyword, setKeyword] = useState('');
  const [debounced, setDebounced] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [selected, setSelected] = useState<number | null>(null);
  /** 刚双击打开编辑器的卡片 id：播放轻触弹起反馈 */
  const [openingId, setOpeningId] = useState<number | null>(null);
  const openingTimerRef = useRef<number | null>(null);
  /** 鼠标停在上面、正在播放的那张 GIF */
  const [playing, setPlaying] = useState<number | null>(null);
  /** 页面共享单一右键菜单状态 */
  const [ctxMenu, setCtxMenu] = useState<LibraryCtxMenu | null>(null);
  const [liveOcr, setLiveOcr] = useState<LibraryOcrStatus | null>(null);
  const [ocrActionBusy, setOcrActionBusy] = useState(false);
  const ocrEventSeqRef = useRef(0);
  const prevOcrRunningRef = useRef(false);

  const ocrStatusQuery = useQuery({
    queryKey: ['library-ocr-status'],
    queryFn: library.ocrStatus,
    staleTime: 10_000,
  });
  const ocrStatus = liveOcr ?? ocrStatusQuery.data ?? null;

  useEvent('library-ocr-progress', (st) => {
    ocrEventSeqRef.current += 1;
    qc.setQueryData<LibraryOcrStatus>(['library-ocr-status'], st);
    setLiveOcr(st.running ? st : null);
    if (prevOcrRunningRef.current && !st.running) {
      void qc.invalidateQueries({ queryKey: ['library-ocr-status'] });
    }
    prevOcrRunningRef.current = st.running;
  });

  useEvent('library-changed', () => {
    void qc.invalidateQueries({
      queryKey: ['library-ocr-status'],
      refetchType: !document.hidden ? 'active' : 'none',
    });
  });

  const startOcr = useCallback(
    async (groupKey: string | null, shotIds: number[] | null) => {
      if (ocrActionBusy) return;
      setOcrActionBusy(true);
      const seqAtCall = ocrEventSeqRef.current;
      try {
        const st = await library.ocrBackfillStart({ shotIds, groupKey });
        if (ocrEventSeqRef.current === seqAtCall) {
          qc.setQueryData<LibraryOcrStatus>(['library-ocr-status'], st);
          setLiveOcr(st.running ? st : null);
          prevOcrRunningRef.current = st.running;
        }
      } catch (err) {
        notify.error(err);
      } finally {
        setOcrActionBusy(false);
      }
    },
    [ocrActionBusy, qc],
  );

  const startGroupOcr = useCallback(
    (groupKey: string, shotIds: number[]) => {
      void startOcr(groupKey, shotIds);
    },
    [startOcr],
  );

  const cancelOcr = useCallback(() => {
    if (ocrActionBusy) return;
    setOcrActionBusy(true);
    const seqAtCall = ocrEventSeqRef.current;
    void library
      .ocrBackfillCancel()
      .then((st) => {
        if (ocrEventSeqRef.current === seqAtCall) {
          qc.setQueryData<LibraryOcrStatus>(['library-ocr-status'], st);
          setLiveOcr(st.running ? st : null);
          prevOcrRunningRef.current = st.running;
        }
      })
      .catch(notify.error)
      .finally(() => setOcrActionBusy(false));
  }, [ocrActionBusy, qc]);

  const openOcrMenu = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>, groupKey: string) => {
      setCtxMenu({ kind: 'ocr', groupKey, x: e.clientX, y: e.clientY });
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (openingTimerRef.current !== null) window.clearTimeout(openingTimerRef.current);
    };
  }, []);

  const openShotEditor = (s: Shot) => {
    setSelected(s.id);
    setOpeningId(s.id);
    if (openingTimerRef.current !== null) window.clearTimeout(openingTimerRef.current);
    openingTimerRef.current = window.setTimeout(() => {
      openingTimerRef.current = null;
      setOpeningId((cur) => (cur === s.id ? null : cur));
    }, 130);
    run(s.kind === 'gif' ? library.reveal(s.id) : editor.openShot(s.id));
  };

  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(keyword.trim()), 250);
    return () => window.clearTimeout(id);
  }, [keyword]);

  const query = useShots({
    keyword: debounced || undefined,
    favoriteOnly: filter === 'favorite',
    kind: filter === 'longshot' || filter === 'gif' ? filter : null,
  });
  const shots = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
  const total = query.data?.pages[0]?.total ?? 0;

  const groups = useMemo(() => {
    const now = Date.now();
    const out: { groupKey: string; title: string; items: Shot[] }[] = [];
    for (const s of shots) {
      const groupKey = dayGroupKey(s.createdAt, now);
      const last = out[out.length - 1];
      if (last?.groupKey === groupKey) last.items.push(s);
      else out.push({ groupKey, title: dayGroup(s.createdAt, now, i18n.language), items: [s] });
    }
    return out;
  }, [shots, i18n.language]);

  const run = (p: Promise<unknown>) => void p.catch(notify.error);

  // 多选（按住 Ctrl 点选 / 框选）、复制、拖出窗口粘贴，和剪贴板一样（见 cardGestures）
  const bodyRef = useRef<HTMLDivElement>(null);
  const { picked, toggle: togglePick, clear: clearPicks } = useMultiPick(bodyRef, true);

  // 监听滚动容器内容区宽度，按 .lib-grid (minmax(196px, 1fr), gap: 16px) 精确算列数与行高
  const [gridWidth, setGridWidth] = useState(0);
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const readWidth = () => {
      const cs = window.getComputedStyle(el);
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      return Math.max(0, el.clientWidth - padX);
    };
    setGridWidth(readWidth());
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      const w = entry ? entry.contentRect.width : readWidth();
      setGridWidth((prev) => (Math.abs(prev - w) >= 1 ? w : prev));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const effectiveWidth = gridWidth > 0 ? gridWidth : 848;
  const cols = Math.max(1, Math.floor((effectiveWidth + LIB_GAP) / (LIB_MIN_COL + LIB_GAP)));
  const cardWidth = (effectiveWidth - (cols - 1) * LIB_GAP) / cols;
  const cardHeight = Math.round(cardWidth * (10 / 16) + LIB_META_H);

  const loadedPendingCount = useMemo(
    () => shots.reduce((n, s) => (s.kind !== 'gif' && s.ocrText == null ? n + 1 : n), 0),
    [shots],
  );
  const totalPending = Math.max(ocrStatus?.pendingCount ?? 0, loadedPendingCount);

  const rows = useMemo<LibRow[]>(() => {
    const out: LibRow[] = [];
    for (const g of groups) {
      const pendingIds = g.items
        .filter((s) => s.kind !== 'gif' && s.ocrText == null)
        .map((s) => s.id);
      out.push({ kind: 'header', key: `h:${g.groupKey}`, groupKey: g.groupKey, title: g.title, pendingIds });
      for (let i = 0; i < g.items.length; i += cols) {
        const slice = g.items.slice(i, i + cols);
        out.push({
          kind: 'row',
          key: `r:${g.groupKey}:${i}`,
          items: slice,
          startIdx: i,
          isLastInGroup: i + cols >= g.items.length,
        });
      }
    }
    return out;
  }, [groups, cols]);

  const firstPendingGroupKey = useMemo(() => {
    for (const row of rows) {
      if (row.kind === 'header' && row.pendingIds.length > 0) {
        return row.groupKey;
      }
    }
    return null;
  }, [rows]);

  const virt = useVirtualizer({
    count: rows.length,
    getScrollElement: () => bodyRef.current,
    estimateSize: (i) => {
      const row = rows[i];
      if (!row || row.kind === 'header') return LIB_HEADER_H;
      return cardHeight + (row.isLastInGroup ? LIB_GROUP_GAP : LIB_GAP);
    },
    getItemKey: (i) => rows[i]?.key ?? i,
    overscan: 4,
  });

  // 仅在真实截图 ID 列表发生增删变更时播放 FLIP（滚动、缩放与尾部翻页追加绝不触发）
  const shotIds = useMemo(() => shots.map((s) => s.id), [shots]);
  const shotIdsKey = useMemo(() => shotIds.join(','), [shotIds]);
  const prevRectsRef = useRef<Map<string, DOMRect>>(new Map());
  const prevScrollTopRef = useRef(0);
  const prevIdsRef = useRef<number[]>([]);
  const prevIdsKeyRef = useRef('');

  // 首屏卡片完成入场或发生首次滚动后标记为 settled，避免虚拟滚动复用挂载时重播入场延迟
  const [settled, setSettled] = useState(false);
  const hasShots = shots.length > 0;
  useEffect(() => {
    if (settled || !hasShots) return;
    const id = window.setTimeout(() => setSettled(true), 320);
    const el = bodyRef.current;
    const onScroll = () => setSettled(true);
    el?.addEventListener('scroll', onScroll, { passive: true, once: true });
    return () => {
      window.clearTimeout(id);
      el?.removeEventListener('scroll', onScroll);
    };
  }, [settled, hasShots]);

  useLayoutEffect(() => {
    prevRectsRef.current = new Map();
    virt.measure();
  }, [virt, cols, cardHeight]);

  const vItems = virt.getVirtualItems();
  const lastVirtualIndex = vItems[vItems.length - 1]?.index ?? -1;
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query;
  useEffect(() => {
    if (
      rows.length > 0 &&
      lastVirtualIndex >= rows.length - 5 &&
      hasNextPage &&
      !isFetchingNextPage &&
      !isFetchNextPageError
    ) {
      void fetchNextPage();
    }
  }, [lastVirtualIndex, rows.length, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);

  useLayoutEffect(() => {
    prevRectsRef.current = new Map();
    prevIdsRef.current = [];
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [filter, debounced]);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const prevIds = prevIdsRef.current;
    const isTailAppend =
      prevIds.length > 0 &&
      shotIds.length > prevIds.length &&
      prevIds.every((id, i) => shotIds[i] === id);
    if (
      !isTailAppend &&
      prevIdsKeyRef.current !== '' &&
      prevIdsKeyRef.current !== shotIdsKey &&
      prevRectsRef.current.size > 0 &&
      Math.abs(el.scrollTop - prevScrollTopRef.current) < 1
    ) {
      const { config, playbackRate } = useMotionStore.getState();
      playFlipRects(el, prevRectsRef.current, {
        duration: Math.round((config.listDuration * config.listSpeed) / playbackRate),
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      });
    }
    prevIdsRef.current = shotIds;
    prevIdsKeyRef.current = shotIdsKey;
    prevScrollTopRef.current = el.scrollTop;
    prevRectsRef.current = captureFlipRects(el);
  }, [shotIdsKey, shotIds]);

  const ctrlHeld = useKeyHeld('Control');
  const pickMode = ctrlHeld || picked.size > 0;
  useEffect(() => clearPicks(), [filter, debounced, clearPicks]);
  const pickedInOrder = () => shots.filter((s) => picked.has(s.id)).map((s) => s.id);
  const copyPicked = () => {
    const ids = pickedInOrder();
    if (ids.length) run(library.copyMany(ids).then(() => notify.success(t('clip.copiedMany', { count: ids.length }))));
  };
  usePickKeys(picked.size, copyPicked, clearPicks);
  const { dragging, onPointerDown } = useCardDrag({
    idsFor: (id) => (picked.has(id) ? pickedInOrder() : [id]),
    itemsFor: (ids) =>
      ids
        .map((id) => shots.find((s) => s.id === id))
        .filter((s): s is Shot => !!s)
        .map((s) =>
          ghostItem({ id: s.id, type: 'image', filePath: s.filePath, thumbPath: s.thumbPath ?? s.filePath, width: s.width, height: s.height, sourceApp: s.sourceApp, lastUsedAt: s.createdAt }),
        ),
    onDropOutside: (ids) => run(library.dropPaste(ids)),
  });
  const draggingIds = new Set(dragging ?? []);

  const remove = async (shot: Shot) => {
    if (await confirmDialog({ title: t('library.deleteTitle'), body: t('library.deleteBody'), confirmLabel: t('common.delete'), danger: true })) {
      const el = bodyRef.current;
      if (el) {
        prevScrollTopRef.current = el.scrollTop;
        prevRectsRef.current = captureFlipRects(el);
      }
      run(library.remove([shot.id]));
    }
  };

  const openContextMenu = (e: React.MouseEvent, shot: Shot) => {
    e.preventDefault();
    e.stopPropagation();
    setCtxMenu({ kind: 'shot', shot, x: e.clientX, y: e.clientY });
  };

  // 卡片的回调都走这个不变的对象（里面转给每次渲染的最新版本），卡片才能 memo：
  // 鼠标移到一张 GIF 上、选中一张、按住 Ctrl 时，只有变了的那几张重新渲染，不是整页
  const latest = useRef({ run, remove, setSelected, setPlaying, togglePick, onPointerDown, openShotEditor, openContextMenu });
  latest.current = { run, remove, setSelected, setPlaying, togglePick, onPointerDown, openShotEditor, openContextMenu };
  const actions = useMemo<ShotActions>(
    () => ({
      run: (p) => latest.current.run(p),
      remove: (shot) => void latest.current.remove(shot),
      select: (id) => latest.current.setSelected(id),
      hover: (id, inside) => latest.current.setPlaying((p) => (inside ? id : p === id ? null : p)),
      togglePick: (id) => latest.current.togglePick(id),
      pointerDown: (e, id) => latest.current.onPointerDown(e, id),
      openEditor: (shot) => latest.current.openShotEditor(shot),
      contextMenu: (e, shot) => latest.current.openContextMenu(e, shot),
    }),
    [],
  );

  // GIF 是动图：不能进编辑器、不能另存成图片；复制是按文件复制，贴图、识字用第一帧
  const ctxMenuItems = useMemo<MenuItemSpec[]>(() => {
    if (!ctxMenu) return [];
    if (ctxMenu.kind === 'ocr') {
      const autoFlag = settings?.capture.libraryAutoOcr ?? true;
      const idleSecs = settings?.screenRecord.idleOcrAfterSecs ?? 120;
      const autoEnabled = Boolean(autoFlag) && idleSecs > 0;
      const hasCustomDelay =
        autoEnabled && idleSecs > 0 && !(IDLE_OCR_DELAYS as readonly number[]).includes(idleSecs);
      const groupRow = rows.find((r) => r.kind === 'header' && r.groupKey === ctxMenu.groupKey);
      const livePendingCount = groupRow && groupRow.kind === 'header' ? groupRow.pendingIds.length : 0;
      const patchSettings = (mutate: (d: Settings) => void) => {
        if (!settings) return;
        actions.run(useSettingsStore.getState().update(mutate));
      };
      const items: MenuItemSpec[] = [];
      if (ocrStatus?.running) {
        items.push(
          {
            label: t('library.ocrMenu.pause'),
            icon: Pause,
            disabled: ocrActionBusy,
            onSelect: cancelOcr,
          },
          { separator: true },
        );
      }
      items.push(
        {
          label: t('library.ocrMenu.autoOnIdle'),
          selected: autoEnabled,
          disabled: !settings,
          onSelect: () => {
            patchSettings((d) => {
              if (autoEnabled) {
                d.capture.libraryAutoOcr = false;
              } else {
                d.capture.libraryAutoOcr = true;
                if ((d.screenRecord.idleOcrAfterSecs ?? 120) <= 0) {
                  d.screenRecord.idleOcrAfterSecs = 120;
                }
              }
            });
          },
        },
        { separator: true },
        ...IDLE_OCR_DELAYS.map((secs) => ({
          label: t(`library.ocrMenu.delay${secs}`),
          selected: autoEnabled && idleSecs === secs,
          disabled: !settings,
          onSelect: () => {
            patchSettings((d) => {
              d.screenRecord.idleOcrAfterSecs = secs;
              d.capture.libraryAutoOcr = true;
            });
          },
        })),
      );
      if (hasCustomDelay) {
        items.push({
          label: t('library.ocrMenu.delayCustom', { secs: idleSecs }),
          selected: true,
          disabled: !settings,
          onSelect: () => {
            patchSettings((d) => {
              d.screenRecord.idleOcrAfterSecs = idleSecs;
              d.capture.libraryAutoOcr = true;
            });
          },
        });
      }
      if (totalPending > livePendingCount && !ocrStatus?.running) {
        items.push(
          { separator: true },
          {
            label: t('library.ocrMenu.runAll', { count: totalPending }),
            icon: ScanText,
            disabled: ocrActionBusy,
            onSelect: () => void startOcr(null, null),
          },
        );
      }
      return items;
    }
    const s = shots.find((x) => x.id === ctxMenu.shot.id) ?? ctxMenu.shot;
    return [
      ...(s.kind === 'gif' ? [] : [{ label: t('library.edit'), icon: PenLine, onSelect: () => actions.openEditor(s) }]),
      { label: t('library.copy'), icon: Copy, onSelect: () => actions.run(library.copy(s.id)) },
      { label: t('library.pin'), icon: Pin, onSelect: () => actions.run(library.pin(s.id)) },
      { label: t('library.ocr'), icon: ScanText, onSelect: () => actions.run(library.ocr(s.id)) },
      { separator: true },
      ...(s.kind === 'gif' ? [] : [{ label: t('library.saveAs'), icon: Download, onSelect: () => actions.run(library.saveAs(s.id)) }]),
      { label: t('library.reveal'), icon: FolderOpen, onSelect: () => actions.run(library.reveal(s.id)) },
      { label: s.favorite ? t('library.unfavorite') : t('library.favorite'), icon: Star, onSelect: () => actions.run(library.setFavorite(s.id, !s.favorite)) },
      { separator: true },
      { label: t('common.delete'), icon: Trash2, danger: true, onSelect: () => actions.remove(s) },
    ];
  }, [ctxMenu, shots, rows, t, actions, settings, totalPending, ocrStatus?.running, ocrActionBusy, startOcr, cancelOcr]);

  return (
    <section className="page">
      <div className="page__head">
        <div>
          <h1 className="page__title">{t('nav.library')}</h1>
          <div className="page__sub">{t('library.count', { count: total })}</div>
        </div>
        <PickBar count={picked.size} onCopy={copyPicked} onClear={clearPicks} />
        <span className="page__spacer" />
        <div className="chips">
          {(['all', 'favorite', 'longshot', 'gif'] as Filter[]).map((f) => (
            <button key={f} type="button" className="chip" data-active={filter === f} onClick={() => setFilter(f)}>
              {t(`library.filter.${f}`)}
            </button>
          ))}
        </div>
        <SearchField value={keyword} onChange={setKeyword} placeholder={t('library.search')} style={{ width: 220 }} />
      </div>
      <div ref={bodyRef} className="page__body page__body--pickable" data-settled={settled ? '1' : undefined} onClick={() => setSelected(null)}>
        {query.isLoading ? (
          <div className="load-more">
            <Spinner size={20} />
          </div>
        ) : shots.length === 0 ? (
          <EmptyState
            icon={Images}
            title={debounced ? t('library.noMatch') : t('library.empty')}
            description={debounced ? t('library.noMatchDesc') : t('library.emptyDesc')}
          />
        ) : (
          <div data-marquee-origin style={{ height: virt.getTotalSize(), position: 'relative' }}>
            {vItems.map((v) => {
              const row = rows[v.index];
              if (!row) return null;
              if (row.kind === 'header') {
                return (
                  <div
                    key={row.key}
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
                    <div className="lib-group__bar">
                      <div className="lib-group__title" style={{ position: 'static', marginBottom: 0 }}>
                        {row.title}
                      </div>
                      {filter !== 'gif' && (
                        <LibraryGroupOcrPill
                          groupKey={row.groupKey}
                          groupTitle={row.title}
                          pendingIds={row.pendingIds}
                          isGlobalProgressTarget={row.groupKey === firstPendingGroupKey}
                          status={ocrStatus}
                          busy={ocrActionBusy}
                          onStartGroup={startGroupOcr}
                          onCancel={cancelOcr}
                          onContextMenu={openOcrMenu}
                        />
                      )}
                    </div>
                  </div>
                );
              }
              return (
                <div
                  key={row.key}
                  data-index={v.index}
                  ref={virt.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${v.start}px)`,
                    paddingBottom: row.isLastInGroup ? LIB_GROUP_GAP : LIB_GAP,
                  }}
                >
                  <div className="lib-grid" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
                    {row.items.map((s, i) => (
                      <ShotCard
                        key={s.id}
                        shot={s}
                        index={row.startIdx + i}
                        selected={selected === s.id}
                        opening={openingId === s.id}
                        picked={picked.has(s.id)}
                        dragging={draggingIds.has(s.id)}
                        pickMode={pickMode}
                        playing={playing === s.id}
                        actions={actions}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div className="load-more">
          {query.isFetchingNextPage && <Spinner size={16} />}
          {!query.hasNextPage && shots.length > 30 && <Button variant="ghost" size="sm" disabled>{t('library.end')}</Button>}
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

/** 卡片回调（不变的一个对象，见 LibraryPage 里的 actions） */
type ShotActions = {
  run: (p: Promise<unknown>) => void;
  remove: (shot: Shot) => void;
  select: (id: number) => void;
  /** 鼠标进 / 出一张 GIF：进来就播它，出去时还是它就停 */
  hover: (id: number, inside: boolean) => void;
  togglePick: (id: number) => void;
  pointerDown: (e: React.PointerEvent<HTMLElement>, id: number) => void;
  openEditor: (shot: Shot) => void;
  contextMenu: (e: React.MouseEvent, shot: Shot) => void;
};

const ShotCard = memo(function ShotCard({
  shot: s,
  index,
  selected,
  opening,
  picked,
  dragging,
  pickMode,
  playing,
  actions,
}: {
  shot: Shot;
  index: number;
  selected: boolean;
  opening: boolean;
  picked: boolean;
  dragging: boolean;
  pickMode: boolean;
  /** 鼠标停在上面、正在播放的 GIF */
  playing: boolean;
  actions: ShotActions;
}) {
  const { t } = useTranslation();
  const src = assetUrl(playing ? s.filePath : (s.thumbPath ?? s.filePath));
  const [imgBroken, setImgBroken] = useState(false);

  useEffect(() => {
    setImgBroken(false);
  }, [src]);

  return (
    <div
      className="shot"
      data-flip-key={String(s.id)}
      data-clip-id={s.id}
      data-selected={selected}
      data-opening={opening || undefined}
      data-picked={picked}
      data-dragging={dragging}
      style={{ '--shot-i': index < 8 ? index : 0 } as React.CSSProperties}
      onClick={(e) => {
        e.stopPropagation();
        if (!modKey(e)) actions.select(s.id);
      }}
      onContextMenu={(e) => actions.contextMenu(e, s)}
      onDoubleClick={(e) => !modKey(e) && actions.openEditor(s)}
      onPointerDown={(e) => actions.pointerDown(e, s.id)}
      onMouseEnter={s.kind === 'gif' ? () => actions.hover(s.id, true) : undefined}
      onMouseLeave={s.kind === 'gif' ? () => actions.hover(s.id, false) : undefined}
      title={formatDateTime(s.createdAt)}
    >
      {pickMode && <PickCheck checked={picked} onToggle={() => actions.togglePick(s.id)} />}
      <div className="shot__thumb" data-broken={!src || imgBroken || undefined}>
        {/* GIF 平时是第一帧的缩略图，鼠标移上去才播（一页动图一起播太吵，也费电） */}
        {!src || imgBroken ? (
          <div className="shot__thumb-fallback" aria-hidden>
            <Images size={22} strokeWidth={1.5} />
          </div>
        ) : (
          <img
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            onError={() => setImgBroken(true)}
          />
        )}
      </div>
      <div className="shot__meta">
        <span>{s.sourceApp ?? formatDateTime(s.createdAt).slice(11)}</span>
        <span className="cn-numeric">
          {s.width}×{s.height}
        </span>
        <span>{formatBytes(s.sizeBytes)}</span>
      </div>
      <div className="shot__badge">
        {s.kind === 'longshot' && <span>{t('library.longshot')}</span>}
        {s.kind === 'gif' && <span>GIF</span>}
        {s.favorite && (
          <span>
            <Star size={10} fill="currentColor" strokeWidth={0} />
          </span>
        )}
      </div>
      <div className="shot__hover" onClick={(e) => e.stopPropagation()}>
        <button type="button" data-tip={t('library.copy')} data-tip-side="bottom" onClick={() => actions.run(library.copy(s.id))}>
          <Copy size={13} strokeWidth={1.75} />
        </button>
        <button type="button" data-tip={t('library.pin')} data-tip-side="bottom" onClick={() => actions.run(library.pin(s.id))}>
          <Pin size={13} strokeWidth={1.75} />
        </button>
        <button type="button" data-tip={t('library.ocr')} data-tip-side="bottom" onClick={() => actions.run(library.ocr(s.id))}>
          <ScanText size={13} strokeWidth={1.75} />
        </button>
      </div>
    </div>
  );
});
