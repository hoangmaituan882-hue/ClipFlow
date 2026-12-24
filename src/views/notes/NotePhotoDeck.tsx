// 纸上贴影（NotePhotoDeck）：便签内与文字、纸面尺寸和谐统一的拍立得式照片展示与堆叠组件。
// - 单图：柔和纸面镶边与留白呼吸感，右下角手柄自由调大小自适应布局；
// - 多图默认「堆叠模式（Stack）」：微倾手叠照片卡，悬停呼气扇开，点击翻牌；一键切换「平铺模式（Grid）」随大小自适应 1/2/3 列；
// - 一键复制图片（卡片 + 灯箱均支持，Copy → ✓ 弹性反馈），随时贴回微信/飞书；
// - 按住拖拽：拖出便签窗口松手直接粘贴到微信/飞书/桌面；拖回便签内支持四向落点（上 / 下 / 靠右环绕 / 靠左环绕），并联动 @chenglou/pretext 实时流式文字绕排！

import './note-photo-deck.css';

import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Layers,
  LayoutGrid,
  Maximize2,
  WrapText,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { notes } from '@/lib/ipc/workspace';
import { closeTopLayerDialog, getClampedClickOrigin, useRecedeBackdrop } from '@/lib/motion';
import { assetUrl, loadDataDir } from '@/lib/platform';

import type { NoteImageItem, NoteImagePlacement } from './noteImages';
import type { CanvasObstacleBox, FloatObstacleRect } from './notePretextWrap';

export type PhotoDeckMode = 'stack' | 'grid';

const NEXT_PLACEMENT: Record<NoteImagePlacement, NoteImagePlacement> = {
  bottom: 'right',
  right: 'left',
  left: 'top',
  top: 'bottom',
  free: 'bottom',
};

const NEXT_PLACEMENT_TIP: Record<NoteImagePlacement, string> = {
  bottom: '靠右环绕',
  right: '靠左环绕',
  left: '移至上方',
  top: '移至下方',
  free: '归位到底部',
};

export interface NotePhotoDeckProps {
  noteId: string;
  images: NoteImageItem[];
  placement?: NoteImagePlacement;
  /** Pretext 为当前正文自动估算的靠左/靠右环绕初始占比（%） */
  defaultFloatWidthPct?: number;
  /** 刚刚拖入/粘贴的新图相对路径集合，触发落纸弹性动画 */
  freshPaths?: Set<string>;
  /** 仅用于展示时隐藏删除/重排/调整控件 */
  readOnly?: boolean;
  onRemove?: (relPath: string) => void;
  onReorder?: (fromIdx: number, toIdx: number) => void;
  onPlacementChange?: (next: NoteImagePlacement) => void;
  /** 自由画布拖拽落点回调（任意 `(xPct, yPx)` 坐标 + 宽度占比） */
  onFreeMove?: (pos: { xPct: number; yPx: number; widthPct?: number; heightPx?: number }) => void;
  onResize?: (heightPx: number, widthPct?: number) => void;
  /** 拖拽图片中（含拖出窗口粘贴）时通知父窗暂缓失焦自动收起 */
  onDragActiveChange?: (active: boolean) => void;
  /** 拖移图片预览上下落点时通知父窗展示纸面虚线槽 */
  onPlacementHintChange?: (hint: NoteImagePlacement | null) => void;
  /** 拖拽或缩放进入自由/环绕态时推送实时障碍矩形，驱动 @chenglou/pretext 120fps 绕排预览 */
  onLiveWrapPreview?: (obstacle: FloatObstacleRect | null) => void;
  /** 自由画布模式下向父窗汇报实时渲染边界，驱动编辑区文字实时避让 */
  onFreeObstacleChange?: (box: CanvasObstacleBox | null) => void;
}

const MODE_STORAGE_PREFIX = 'clipflow-note-photo-mode:';

function readStoredMode(noteId: string): PhotoDeckMode {
  try {
    const v = window.localStorage.getItem(`${MODE_STORAGE_PREFIX}${noteId}`);
    if (v === 'grid' || v === 'stack') return v;
  } catch {
    // ignore
  }
  return 'stack';
}

interface PhotoDragGhost {
  active: boolean;
  src: string;
  x: number;
  y: number;
  outside: boolean;
  hoverGridIdx: number | null;
}

interface PhotoLiveDrag {
  leftPx: number;
  topPx: number;
  widthPx: number;
  tiltDeg: number;
  outside: boolean;
}

export function NotePhotoDeck({
  noteId,
  images,
  placement = 'bottom',
  defaultFloatWidthPct = 46,
  freshPaths,
  readOnly = false,
  onRemove,
  onReorder,
  onPlacementChange,
  onFreeMove,
  onResize,
  onDragActiveChange,
  onPlacementHintChange,
  onLiveWrapPreview,
  onFreeObstacleChange,
}: NotePhotoDeckProps) {
  const [dataReady, setDataReady] = useState(false);
  const [mode, setMode] = useState<PhotoDeckMode>(() => readStoredMode(noteId));
  const [activeIdx, setActiveIdx] = useState(0);
  const [flickDir, setFlickDir] = useState<1 | -1 | 0>(0);
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [liveHeight, setLiveHeight] = useState<number | null>(null);
  const [liveWidthPct, setLiveWidthPct] = useState<number | null>(null);
  const [liveFreeXPct, setLiveFreeXPct] = useState<number | null>(null);
  const [aspectMap, setAspectMap] = useState<Record<string, number>>({});
  const [isResizing, setIsResizing] = useState(false);
  const [liveDrag, setLiveDrag] = useState<PhotoLiveDrag | null>(null);
  const [justLanded, setJustLanded] = useState(false);
  const [dragGhost, setDragGhost] = useState<PhotoDragGhost>({
    active: false,
    src: '',
    x: 0,
    y: 0,
    outside: false,
    hoverGridIdx: null,
  });

  const deckRef = useRef<HTMLDivElement>(null);
  const flickTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const landTimerRef = useRef<number | null>(null);
  const isInteractingRef = useRef(false);
  const suppressClickRef = useRef(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const onFreeObstacleRef = useRef(onFreeObstacleChange);
  onFreeObstacleRef.current = onFreeObstacleChange;

  useEffect(() => {
    void loadDataDir().then(() => setDataReady(true));
  }, []);

  // 自由画布模式下通过 ResizeObserver 向父窗汇报图片块实时占据矩形，供原生编辑文字实时避让
  const firstImgKey = `${placement}:${images[0]?.xPct ?? ''},${images[0]?.yPx ?? ''},${
    images[0]?.widthPct ?? ''
  },${images[0]?.heightPx ?? ''},${images.length},${mode}`;
  useEffect(() => {
    const cb = onFreeObstacleRef.current;
    if (!cb) return;
    if (isInteractingRef.current) return;
    if (placement !== 'free' || images.length === 0 || !dataReady) {
      cb(null);
      return;
    }
    const el = deckRef.current;
    if (!el) return;
    const report = () => {
      if (!el.isConnected || isInteractingRef.current) return;
      cb({
        id: 'photo-deck',
        left: el.offsetLeft,
        top: el.offsetTop,
        width: el.offsetWidth,
        height: el.offsetHeight,
        gapX: 12,
        gapY: 8,
      });
    };
    report();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
  }, [dataReady, firstImgKey, images.length, placement]);

  useEffect(() => {
    setMode(readStoredMode(noteId));
    setActiveIdx(0);
    setFlickDir(0);
    setLightboxIdx(null);
    setLiveHeight(null);
    setLiveWidthPct(null);
    setLiveFreeXPct(null);
    setLiveDrag(null);
    setJustLanded(false);
  }, [noteId]);

  useEffect(() => {
    setLiveWidthPct(null);
    setLiveFreeXPct(null);
  }, [placement]);

  useEffect(() => {
    if (images.length === 0) {
      setActiveIdx(0);
      setLightboxIdx(null);
    } else if (activeIdx >= images.length) {
      setActiveIdx(images.length - 1);
    }
  }, [activeIdx, images.length]);

  useEffect(() => {
    return () => {
      if (flickTimerRef.current !== null) window.clearTimeout(flickTimerRef.current);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (landTimerRef.current !== null) window.clearTimeout(landTimerRef.current);
    };
  }, []);

  // 新图片加入时自动把最新那张翻到牌堆顶层，让用户立刻看到落纸动效
  useEffect(() => {
    if (freshPaths && freshPaths.size > 0 && images.length > 0) {
      const lastFreshIdx = images.reduce(
        (acc, img, idx) => (freshPaths.has(img.relPath) ? idx : acc),
        -1,
      );
      if (lastFreshIdx >= 0) {
        setActiveIdx(lastFreshIdx);
      }
    }
  }, [freshPaths, images]);

  const clickOriginRef = useRef<{ x: number; y: number } | null>(null);
  const openLightbox = useCallback((idx: number, ev?: { clientX: number; clientY: number }) => {
    clickOriginRef.current = ev ? { x: ev.clientX, y: ev.clientY } : null;
    setLightboxIdx(idx);
  }, []);

  useRecedeBackdrop(lightboxIdx !== null);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (lightboxIdx !== null) {
      dlg.removeAttribute('data-closing');
      if (!dlg.open) {
        try {
          dlg.showModal();
          const pt = clickOriginRef.current;
          const origin = pt
            ? getClampedClickOrigin(dlg.getBoundingClientRect(), pt.x, pt.y)
            : 'center center';
          dlg.style.setProperty('--lightbox-origin', origin);
        } catch {
          // ignore
        }
      }
    } else if (dlg.open) {
      void closeTopLayerDialog(dlg);
    }
  }, [lightboxIdx]);

  const toggleMode = useCallback(() => {
    setMode((prev) => {
      const next: PhotoDeckMode = prev === 'stack' ? 'grid' : 'stack';
      try {
        window.localStorage.setItem(`${MODE_STORAGE_PREFIX}${noteId}`, next);
      } catch {
        // ignore
      }
      return next;
    });
  }, [noteId]);

  const stepStack = useCallback(
    (dir: 1 | -1) => {
      if (images.length <= 1) return;
      if (flickTimerRef.current !== null) {
        window.clearTimeout(flickTimerRef.current);
        flickTimerRef.current = null;
      }
      setFlickDir(dir);
      flickTimerRef.current = window.setTimeout(() => {
        flickTimerRef.current = null;
        setActiveIdx((prev) => (prev + dir + images.length) % images.length);
        setFlickDir(0);
      }, 155);
    },
    [images.length],
  );

  const handleCopyImage = useCallback((relPath: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    void notes
      .copyImage(relPath)
      .then(() => {
        setCopiedPath(relPath);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedPath(null);
        }, 1250);
      })
      .catch(() => undefined);
  }, []);

  /** 按住直接拎起真实照片贴纸：保留精准抓握点 + 速度惯性微倾 + 原位实时文字绕排，拖出窗外则贴至外部应用。 */
  const handleCardPointerDown = useCallback(
    (img: NoteImageItem, origIdx: number, e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, .hmn-photo-resize')) return;
      e.stopPropagation();

      const deckEl = deckRef.current;
      const stageEl = deckEl?.closest<HTMLElement>(
        '.hmn-canvas-stage, .hmn-editor-body-wrap, .hmn-mgr-card__md-wrap',
      );
      const scrollHost = deckEl?.closest<HTMLElement>(
        '.hmn-editor-body-wrap, .hmn-mgr-card__md-wrap',
      );
      const src = assetUrl(img.relPath) ?? '';
      const startX = e.clientX;
      const startY = e.clientY;
      const deckStartRect = deckEl?.getBoundingClientRect();
      const stageW = Math.max(160, Math.round(stageEl?.clientWidth ?? deckStartRect?.width ?? 280));
      const startW = Math.max(72, Math.round(deckStartRect?.width ?? stageW * 0.48));
      const startH = Math.max(64, Math.round(deckStartRect?.height ?? 120));
      const rawGrabX = deckStartRect ? e.clientX - deckStartRect.left : startW / 2;
      const rawGrabY = deckStartRect ? e.clientY - deckStartRect.top : startH / 2;

      const isGridNow = images.length > 1 && mode === 'grid';
      const wasSideOrFree = placement === 'right' || placement === 'left' || placement === 'free';
      const shrinkFromFull = !wasSideOrFree && startW > stageW * 0.72;
      const targetPct = shrinkFromFull
        ? Math.min(60, Math.max(34, defaultFloatWidthPct))
        : Math.round(Math.max(20, Math.min(96, (startW / stageW) * 100)));
      const liveW = shrinkFromFull ? Math.round(stageW * (targetPct / 100)) : Math.min(stageW, startW);
      const estLiveH = shrinkFromFull
        ? Math.max(48, Math.round(startH * (liveW / startW)))
        : startH;
      const grabOffsetX = Math.max(
        14,
        Math.min(liveW - 14, shrinkFromFull ? (rawGrabX / startW) * liveW : rawGrabX),
      );
      const grabOffsetY = Math.max(
        12,
        Math.min(estLiveH - 12, shrinkFromFull ? (rawGrabY / startH) * estLiveH : rawGrabY),
      );

      let dragging = false;
      let lastOutside = false;
      let lastHoverGridIdx: number | null = null;
      let lastPlacementTarget: NoteImagePlacement | null = null;
      let lastFreeDrop: { xPct: number; yPx: number; widthPct: number } | null = null;
      let prevClientX = startX;
      let tiltDeg = 0;
      let tiltDecayTimer: number | null = null;
      let obRafId: number | null = null;
      let dragRafId: number | null = null;
      let pendingLiveDrag: PhotoLiveDrag | null = null;
      let pendingOb: CanvasObstacleBox | null | undefined;
      let liftedMode = !isGridNow;

      const scheduleLiveDrag = (next: PhotoLiveDrag) => {
        pendingLiveDrag = next;
        if (dragRafId !== null) return;
        dragRafId = window.requestAnimationFrame(() => {
          dragRafId = null;
          if (pendingLiveDrag) {
            setLiveDrag(pendingLiveDrag);
            pendingLiveDrag = null;
          }
        });
      };

      const pushObstacle = (box: CanvasObstacleBox | null) => {
        pendingOb = box;
        if (obRafId !== null) return;
        obRafId = window.requestAnimationFrame(() => {
          obRafId = null;
          if (pendingOb !== undefined) {
            onFreeObstacleRef.current?.(pendingOb);
            pendingOb = undefined;
          }
        });
      };

      const onMove = (ev: PointerEvent) => {
        if (!dragging) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
          dragging = true;
          isInteractingRef.current = true;
          suppressClickRef.current = true;
          document.body.style.cursor = 'grabbing';
          onDragActiveChange?.(true);
        }
        ev.preventDefault();

        const outside =
          ev.clientX < -4 ||
          ev.clientX > window.innerWidth + 4 ||
          ev.clientY < -4 ||
          ev.clientY > window.innerHeight + 4;
        lastOutside = outside;

        // 速度驱动纸片惯性微倾：向右扫顺时针倾、向左扫逆时针倾，停顿后柔回轻微悬停倾角
        const vx = ev.clientX - prevClientX;
        prevClientX = ev.clientX;
        tiltDeg = Math.max(-4.6, Math.min(4.6, tiltDeg * 0.62 + vx * 0.25));

        let hoverGridIdx: number | null = null;
        let placementTarget: NoteImagePlacement | null = null;
        lastFreeDrop = null;

        if (!outside && !readOnly) {
          // 多图平铺态在原网格范围内拖移优先重排顺序；拖离网格范围即无缝拎起整叠贴纸自由落位
          if (isGridNow && !liftedMode && onReorder && deckStartRect) {
            const insideGridZone =
              ev.clientX >= deckStartRect.left - 14 &&
              ev.clientX <= deckStartRect.right + 14 &&
              ev.clientY >= deckStartRect.top - 14 &&
              ev.clientY <= deckStartRect.bottom + 14;
            if (insideGridZone) {
              const under = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
              const cardEl = under?.closest<HTMLElement>('[data-photo-grid-idx]');
              if (cardEl) {
                const idx = Number(cardEl.dataset.photoGridIdx);
                if (Number.isInteger(idx) && idx !== origIdx) {
                  hoverGridIdx = idx;
                }
              }
            } else {
              liftedMode = true;
            }
          }

          if (liftedMode && onFreeMove && stageEl) {
            // 拖至滚动区上下缘时温和带动纸面滚动，方便往下方空白纸面自由放置
            if (scrollHost) {
              const hostRect = scrollHost.getBoundingClientRect();
              if (ev.clientY > hostRect.bottom - 26) {
                scrollHost.scrollTop += 7;
              } else if (ev.clientY < hostRect.top + 24 && scrollHost.scrollTop > 0) {
                scrollHost.scrollTop = Math.max(0, scrollHost.scrollTop - 7);
              }
            }

            const sr = stageEl.getBoundingClientRect();
            const curStageW = Math.max(160, Math.round(stageEl.clientWidth));
            const maxLeft = Math.max(0, curStageW - liveW);
            let leftPx = Math.round(Math.max(0, Math.min(maxLeft, ev.clientX - sr.left - grabOffsetX)));
            let topPx = Math.round(Math.max(0, Math.min(2400, ev.clientY - sr.top - grabOffsetY)));
            // 贴近纸面左右/顶部边距 5px 内轻磁吸对齐，其余区域 100% 自由停靠
            if (leftPx <= 5) leftPx = 0;
            else if (maxLeft - leftPx <= 5) leftPx = maxLeft;
            if (topPx <= 4) topPx = 0;

            const xPct = Math.round(Math.max(0, Math.min(86, (leftPx / curStageW) * 100)));
            const liveH = Math.max(64, deckRef.current?.offsetHeight ?? startH);

            lastFreeDrop = { xPct, yPx: topPx, widthPct: targetPct };
            setDragGhost((prev) => (prev.active ? { ...prev, active: false } : prev));
            scheduleLiveDrag({
              leftPx,
              topPx,
              widthPx: liveW,
              tiltDeg: Number(tiltDeg.toFixed(2)),
              outside: false,
            });
            pushObstacle({
              id: 'photo-deck',
              left: leftPx,
              top: topPx,
              width: liveW,
              height: liveH,
              gapX: 12,
              gapY: 8,
            });

            if (tiltDecayTimer !== null) window.clearTimeout(tiltDecayTimer);
            tiltDecayTimer = window.setTimeout(() => {
              tiltDecayTimer = null;
              tiltDeg = -0.6;
              setLiveDrag((cur) => (cur && !cur.outside ? { ...cur, tiltDeg: -0.6 } : cur));
            }, 85);
            lastHoverGridIdx = null;
            return;
          }

          if (hoverGridIdx === null && !onFreeMove && onPlacementChange) {
            const bodyWrap = deckRef.current?.closest<HTMLElement>(
              '.hmn-editor-body-wrap, .hmn-mgr-card__md-wrap',
            );
            if (bodyWrap) {
              const br = bodyWrap.getBoundingClientRect();
              const relX = (ev.clientX - br.left) / Math.max(1, br.width);
              const relY = (ev.clientY - br.top) / Math.max(1, br.height);
              if (relY < 0.21) placementTarget = 'top';
              else if (relY > 0.79) placementTarget = 'bottom';
              else if (relX >= 0.48) placementTarget = 'right';
              else placementTarget = 'left';
            }
          }
        }

        lastHoverGridIdx = hoverGridIdx;
        if (placementTarget !== lastPlacementTarget) {
          lastPlacementTarget = placementTarget;
          const hintForSlots =
            placementTarget === 'top' || placementTarget === 'bottom'
              ? placementTarget !== placement
                ? placementTarget
                : null
              : null;
          onPlacementHintChange?.(hintForSlots);
        }

        if (outside) {
          setLiveDrag((cur) => (cur ? { ...cur, outside: true } : null));
          setDragGhost({
            active: true,
            src,
            x: Math.round(ev.clientX),
            y: Math.round(ev.clientY),
            outside: true,
            hoverGridIdx: null,
          });
        } else {
          // 仅在多图网格内交换顺序或无自由画布回调时使用极轻单图跟随缩影
          setLiveDrag(null);
          setDragGhost({
            active: true,
            src,
            x: Math.round(ev.clientX),
            y: Math.round(ev.clientY),
            outside: false,
            hoverGridIdx,
          });
        }
      };

      const finish = (cancelled: boolean) => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        if (tiltDecayTimer !== null) window.clearTimeout(tiltDecayTimer);
        if (obRafId !== null) window.cancelAnimationFrame(obRafId);
        if (dragRafId !== null) window.cancelAnimationFrame(dragRafId);
        pendingLiveDrag = null;
        document.body.style.cursor = '';
        isInteractingRef.current = false;
        onPlacementHintChange?.(null);
        onLiveWrapPreview?.(null);
        setLiveDrag(null);
        setDragGhost({
          active: false,
          src: '',
          x: 0,
          y: 0,
          outside: false,
          hoverGridIdx: null,
        });

        if (!dragging) return;
        window.setTimeout(() => {
          suppressClickRef.current = false;
          onDragActiveChange?.(false);
        }, 120);

        if (cancelled) {
          if (placement !== 'free') onFreeObstacleRef.current?.(null);
          return;
        }

        if (lastOutside) {
          if (placement !== 'free') onFreeObstacleRef.current?.(null);
          void notes.dropPasteImage(img.relPath).catch(() => undefined);
          return;
        }
        if (lastHoverGridIdx !== null && onReorder) {
          onReorder(origIdx, lastHoverGridIdx);
          return;
        }
        if (lastFreeDrop && onFreeMove) {
          onFreeMove(lastFreeDrop);
          setJustLanded(true);
          if (landTimerRef.current !== null) window.clearTimeout(landTimerRef.current);
          landTimerRef.current = window.setTimeout(() => {
            landTimerRef.current = null;
            setJustLanded(false);
          }, 260);
          return;
        }
        if (lastPlacementTarget && lastPlacementTarget !== placement && onPlacementChange) {
          onPlacementChange(lastPlacementTarget);
        }
      };

      const onUp = () => finish(false);
      const onCancel = () => finish(true);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    },
    [
      defaultFloatWidthPct,
      images.length,
      mode,
      onDragActiveChange,
      onFreeMove,
      onLiveWrapPreview,
      onPlacementChange,
      onPlacementHintChange,
      onReorder,
      placement,
      readOnly,
    ],
  );

  /** 原位自由缩放手柄：单图严格锁定原始宽高比完整缩放（绝不裁切、绝不留空边），自由画布态同步驱动真实文字避让。 */
  const handleResizePointerDown = useCallback(
    (e: React.PointerEvent<HTMLSpanElement>) => {
      if (e.button !== 0 || readOnly || !onResize) return;
      e.preventDefault();
      e.stopPropagation();

      const isSingle = images.length === 1;
      const isFreeNow = placement === 'free';
      const isFloatNow = placement === 'right' || placement === 'left';
      const storedH = images[0]?.heightPx;
      const storedW = images[0]?.widthPct;
      const curX = images[0]?.xPct ?? 0;
      const curY = images[0]?.yPx ?? 0;
      const flipLeft = placement === 'right' || (isFreeNow && curX > 45);

      const stageEl = deckRef.current?.closest<HTMLElement>(
        '.hmn-canvas-stage, .hmn-editor-body-wrap, .hmn-mgr-card__md-wrap',
      );
      const wrapW = Math.max(180, Math.round(stageEl?.clientWidth ?? deckRef.current?.clientWidth ?? 280));
      const cardEl = (e.currentTarget as HTMLElement).closest<HTMLElement>('.hmn-photo-card');
      const cardRect = cardEl?.getBoundingClientRect();
      const imgEl = cardEl?.querySelector<HTMLImageElement>('img.hmn-photo-card__img');
      const firstPath = images[0]?.relPath;
      const measuredRatio =
        imgEl && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0
          ? imgEl.naturalWidth / imgEl.naturalHeight
          : firstPath && aspectMap[firstPath]
            ? aspectMap[firstPath]!
            : cardRect && cardRect.height > 12
              ? (cardRect.width - 6) / Math.max(12, cardRect.height - 6)
              : 4 / 3;

      const startWPx = Math.max(68, Math.round(cardRect?.width ?? wrapW * 0.6));
      const startHPx = Math.max(52, Math.round(cardRect?.height ?? storedH ?? 140));
      const startWPct = Math.max(20, Math.min(100, (startWPx / wrapW) * 100));
      const startH =
        liveHeight ??
        storedH ??
        (isFloatNow || isFreeNow ? (isSingle ? startHPx : 118) : isSingle ? startHPx : mode === 'stack' ? 146 : 104);
      const startW =
        isFloatNow || isFreeNow
          ? liveWidthPct ?? (storedW && storedW <= 96 ? storedW : Math.round(startWPct))
          : liveWidthPct ?? storedW ?? Math.round(startWPct);

      const startX = e.clientX;
      const startY = e.clientY;
      let curH = startH;
      let curW = startW;
      let curXPct = curX;
      let obRafId: number | null = null;
      let resizeRafId: number | null = null;
      let pendingResize: { h: number; w?: number; x?: number } | null = null;
      let pendingOb: CanvasObstacleBox | null = null;
      isInteractingRef.current = true;
      setIsResizing(true);
      onDragActiveChange?.(true);

      const scheduleResizeVisual = (h: number, w?: number, x?: number) => {
        pendingResize = { h, w, x };
        if (resizeRafId !== null) return;
        resizeRafId = window.requestAnimationFrame(() => {
          resizeRafId = null;
          if (!pendingResize) return;
          setLiveHeight(pendingResize.h);
          if (pendingResize.w !== undefined) setLiveWidthPct(pendingResize.w);
          if (pendingResize.x !== undefined) setLiveFreeXPct(pendingResize.x);
          pendingResize = null;
        });
      };

      const onMove = (ev: PointerEvent) => {
        ev.preventDefault();
        const dy = ev.clientY - startY;
        const dx = ev.clientX - startX;
        const signedDx = flipLeft ? -dx : dx;

        if (isSingle) {
          const maxWPx = isFreeNow
            ? flipLeft
              ? Math.min(wrapW * 0.96, ((curX + startWPct) / 100) * wrapW)
              : ((100 - curX) / 100) * wrapW
            : isFloatNow
              ? wrapW * 0.72
              : wrapW;
          const minWPx = Math.max(72, Math.round(wrapW * 0.2));
          const minHPx = 54;
          const maxHPx = Math.min(580, Math.max(340, Math.round(wrapW * 1.25)));
          const diag = Math.max(40, Math.hypot(startWPx, startHPx));
          const proj = (signedDx * startWPx + dy * startHPx) / diag;
          const scale = Math.max(0.18, (diag + proj) / diag);

          let nextW = Math.max(minWPx, Math.min(maxWPx, startWPx * scale));
          let nextH = (nextW - 6) / measuredRatio + 6;
          if (nextH > maxHPx) {
            nextH = maxHPx;
            nextW = Math.max(minWPx, Math.min(maxWPx, (nextH - 6) * measuredRatio + 6));
          } else if (nextH < minHPx) {
            nextH = minHPx;
            nextW = Math.max(minWPx, Math.min(maxWPx, (nextH - 6) * measuredRatio + 6));
          }

          curW = Math.round(Math.max(20, Math.min(100, (nextW / wrapW) * 100)));
          curH = Math.round(nextH);

          if (isFreeNow) {
            if (flipLeft) {
              curXPct = Math.round(Math.max(0, Math.min(86, curX + startWPct - curW)));
            }
            scheduleResizeVisual(curH, curW, flipLeft ? curXPct : undefined);
            pendingOb = {
              id: 'photo-deck',
              left: Math.round((curXPct / 100) * wrapW),
              top: curY,
              width: Math.round(nextW),
              height: curH,
              gapX: 12,
              gapY: 8,
            };
            if (obRafId === null) {
              obRafId = window.requestAnimationFrame(() => {
                obRafId = null;
                if (pendingOb) {
                  onFreeObstacleRef.current?.(pendingOb);
                  pendingOb = null;
                }
              });
            }
          } else {
            scheduleResizeVisual(curH, curW);
          }
          return;
        }

        const minH = mode === 'stack' ? 88 : 68;
        const maxH = mode === 'stack' ? 320 : 240;
        curH = Math.round(Math.max(minH, Math.min(maxH, startH + dy)));
        if (isFreeNow) {
          const maxW = flipLeft ? Math.min(96, curX + startW) : 100 - curX;
          curW = Math.round(Math.max(24, Math.min(Math.max(36, maxW), startW + (signedDx / wrapW) * 100)));
          if (flipLeft) {
            curXPct = Math.round(Math.max(0, Math.min(86, curX + startW - curW)));
          }
          scheduleResizeVisual(curH, curW, flipLeft ? curXPct : undefined);
          pendingOb = {
            id: 'photo-deck',
            left: Math.round((curXPct / 100) * wrapW),
            top: curY,
            width: Math.round((curW / 100) * wrapW),
            height: Math.max(curH, deckRef.current?.offsetHeight ?? curH),
            gapX: 12,
            gapY: 8,
          };
          if (obRafId === null) {
            obRafId = window.requestAnimationFrame(() => {
              obRafId = null;
              if (pendingOb) {
                onFreeObstacleRef.current?.(pendingOb);
                pendingOb = null;
              }
            });
          }
        } else if (isFloatNow) {
          curW = Math.round(Math.max(26, Math.min(68, startW + (signedDx / wrapW) * 100)));
          scheduleResizeVisual(curH, curW);
        } else {
          scheduleResizeVisual(curH);
        }
      };

      const finish = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        if (obRafId !== null) window.cancelAnimationFrame(obRafId);
        if (resizeRafId !== null) window.cancelAnimationFrame(resizeRafId);
        pendingResize = null;
        isInteractingRef.current = false;
        setIsResizing(false);
        onLiveWrapPreview?.(null);
        setLiveHeight(null);
        setLiveWidthPct(null);
        setLiveFreeXPct(null);
        if (isFreeNow && onFreeMove) {
          onFreeMove({ xPct: curXPct, yPx: curY, widthPct: curW, heightPx: curH });
        } else {
          onResize(curH, isSingle || isFloatNow || isFreeNow ? curW : undefined);
        }
        window.setTimeout(() => {
          onDragActiveChange?.(false);
        }, 80);
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    },
    [
      aspectMap,
      images,
      liveHeight,
      liveWidthPct,
      mode,
      onDragActiveChange,
      onFreeMove,
      onLiveWrapPreview,
      onResize,
      placement,
      readOnly,
    ],
  );

  const handleLightboxKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDialogElement>) => {
      if (lightboxIdx === null || images.length === 0) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setLightboxIdx((lightboxIdx + 1) % images.length);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setLightboxIdx((lightboxIdx - 1 + images.length) % images.length);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setLightboxIdx(null);
      }
    },
    [images.length, lightboxIdx],
  );

  if (images.length === 0 || !dataReady) return null;

  const isSingle = images.length === 1;
  const isFloat = placement === 'right' || placement === 'left';
  const isFree = placement === 'free';
  const isCompactSide = isFloat || isFree;
  const effectiveMode: PhotoDeckMode = isSingle ? 'grid' : mode;
  const safeActive = Math.min(activeIdx, images.length - 1);

  const curHeight = liveHeight ?? images[0]?.heightPx;
  const curWidthPct = liveWidthPct ?? images[0]?.widthPct;
  const freeXPct = liveFreeXPct ?? images[0]?.xPct ?? 50;
  const freeYPx = images[0]?.yPx ?? 4;
  const sideWidthPct = isFree
    ? Math.min(96, Math.max(20, curWidthPct ?? defaultFloatWidthPct))
    : isFloat
      ? Math.min(72, Math.max(20, curWidthPct && curWidthPct <= 72 ? curWidthPct : defaultFloatWidthPct))
      : undefined;

  // 平铺态按当前缩放高度与是否环绕自适应列数
  const adaptiveGridCols = isSingle
    ? 1
    : isCompactSide || Boolean(liveDrag)
      ? curHeight && curHeight <= 76
        ? 2
        : 1
      : curHeight && curHeight <= 86
        ? 3
        : curHeight && curHeight >= 142
          ? 1
          : 2;

  const stackOrder = images
    .map((img, origIdx) => {
      const rel = (origIdx - safeActive + images.length) % images.length;
      return { img, origIdx, rel };
    })
    .filter((entry) => entry.rel < 4)
    .sort((a, b) => b.rel - a.rel);

  const lightboxItem = lightboxIdx !== null ? images[lightboxIdx] : null;
  const lightboxSrc = lightboxItem ? assetUrl(lightboxItem.relPath) : undefined;

  const rootStyle: React.CSSProperties | undefined = liveDrag
    ? {
        position: 'absolute',
        left: `${liveDrag.leftPx}px`,
        top: `${liveDrag.topPx}px`,
        width: `${liveDrag.widthPx}px`,
        transform: `rotate(${liveDrag.tiltDeg}deg) scale(1.032)`,
        opacity: liveDrag.outside ? 0.26 : 1,
      }
    : isFree
      ? {
          left: `${freeXPct}%`,
          top: `${freeYPx}px`,
          width: `${sideWidthPct}%`,
        }
      : sideWidthPct !== undefined
        ? { width: `${sideWidthPct}%` }
        : undefined;

  return (
    <div
      ref={deckRef}
      className={`hmn-photos${isSingle ? ' is-single' : ''}${
        effectiveMode === 'stack' ? ' is-stack' : ' is-grid'
      }${placement === 'top' ? ' is-placed-top' : ''}${
        placement === 'bottom' ? ' is-placed-bottom' : ''
      }${placement === 'right' ? ' is-float is-float-right' : ''}${
        placement === 'left' ? ' is-float is-float-left' : ''
      }${isFree ? ` is-free-canvas${freeXPct > 45 ? ' is-free-right' : ''}` : ''}${
        liveDrag ? ' is-sticker-lifted' : ''
      }${isResizing ? ' is-resizing' : ''}${justLanded ? ' is-sticker-land' : ''}`}
      style={rootStyle}
    >
      {effectiveMode === 'stack' ? (
        <div
          className="hmn-photos__stack-stage"
          style={curHeight ? { height: curHeight } : undefined}
          onWheel={(e) => {
            if (Math.abs(e.deltaX) > 16) {
              e.preventDefault();
              stepStack(e.deltaX > 0 ? 1 : -1);
            }
          }}
        >
          {stackOrder.map(({ img, origIdx, rel }) => {
            const src = assetUrl(img.relPath);
            const isTop = rel === 0;
            const isFresh = Boolean(freshPaths?.has(img.relPath));
            const isCopied = copiedPath === img.relPath;
            const flickClass =
              isTop && flickDir === 1
                ? ' is-flick-next'
                : isTop && flickDir === -1
                  ? ' is-flick-prev'
                  : '';
            return (
              <div
                key={img.relPath}
                className={`hmn-photo-card hmn-photo-card--stack hmn-photo-card--depth-${rel}${flickClass}${
                  isFresh ? ' is-landing' : ''
                }`}
                style={{ zIndex: 30 - rel * 5 }}
                onPointerDown={(e) => handleCardPointerDown(img, origIdx, e)}
                onClick={(e) => {
                  if (suppressClickRef.current) return;
                  e.stopPropagation();
                  if (isTop) {
                    stepStack(1);
                  } else {
                    setActiveIdx(origIdx);
                  }
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  openLightbox(origIdx, e);
                }}
              >
                {src && (
                  <img
                    className="hmn-photo-card__img"
                    src={src}
                    alt={img.alt || 'note image'}
                    draggable={false}
                    loading="lazy"
                  />
                )}
                {isTop && (
                  <div className="hmn-photo-card__actions" onClick={(e) => e.stopPropagation()}>
                    {!readOnly && onPlacementChange && (
                      <button
                        type="button"
                        className={`hmn-photo-card__act${isFloat ? ' is-active-wrap' : ''}`}
                        data-tip={NEXT_PLACEMENT_TIP[placement]}
                        aria-label={NEXT_PLACEMENT_TIP[placement]}
                        onClick={() => onPlacementChange(NEXT_PLACEMENT[placement])}
                      >
                        <WrapText size={11} strokeWidth={2.1} />
                      </button>
                    )}
                    <button
                      type="button"
                      className={`hmn-photo-card__act${isCopied ? ' is-copied' : ''}`}
                      data-tip={isCopied ? '已复制' : '复制图片'}
                      aria-label="复制图片"
                      onClick={(e) => handleCopyImage(img.relPath, e)}
                    >
                      {isCopied ? (
                        <Check size={11.5} strokeWidth={2.4} />
                      ) : (
                        <Copy size={11} strokeWidth={2.1} />
                      )}
                    </button>
                    <button
                      type="button"
                      className="hmn-photo-card__act"
                      data-tip="查看大图"
                      aria-label="查看大图"
                      onClick={(e) => openLightbox(origIdx, e)}
                    >
                      <Maximize2 size={11} strokeWidth={2.2} />
                    </button>
                    {!readOnly && onRemove && (
                      <button
                        type="button"
                        className="hmn-photo-card__act"
                        data-tip="移除图片"
                        aria-label="移除图片"
                        onClick={() => onRemove(img.relPath)}
                      >
                        <X size={11.5} strokeWidth={2.3} />
                      </button>
                    )}
                  </div>
                )}
                {isTop && !readOnly && onResize && (
                  <span
                    className="hmn-photo-resize"
                    data-tip="调整大小"
                    onPointerDown={handleResizePointerDown}
                  />
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div
          className={`hmn-photos__grid${isSingle ? ' is-single' : ''}`}
          style={
            !isSingle
              ? {
                  gridTemplateColumns: `repeat(${adaptiveGridCols}, minmax(0, 1fr))`,
                }
              : undefined
          }
        >
          {images.map((img, idx) => {
            const src = assetUrl(img.relPath);
            const isFresh = Boolean(freshPaths?.has(img.relPath));
            const isCopied = copiedPath === img.relPath;
            const isReorderTarget = dragGhost.active && dragGhost.hoverGridIdx === idx;
            const natRatio = aspectMap[img.relPath];
            const singleMaxH = curHeight ?? 260;
            const singleCapW =
              isSingle && natRatio ? Math.round(Math.max(48, singleMaxH - 6) * natRatio + 6) : undefined;
            const cardStyle: React.CSSProperties = {
              '--photo-idx': Math.min(idx, 8),
              ...(isSingle && !isCompactSide && !liveDrag
                ? {
                    width: singleCapW
                      ? `min(${curWidthPct ?? 100}%, ${singleCapW}px)`
                      : curWidthPct
                        ? `${curWidthPct}%`
                        : '100%',
                  }
                : {}),
              ...(!isSingle && curHeight ? { height: curHeight, aspectRatio: 'auto' } : {}),
            } as React.CSSProperties;

            return (
              <div
                key={img.relPath}
                data-photo-grid-idx={idx}
                className={`hmn-photo-card hmn-photo-card--grid${isFresh ? ' is-landing' : ''}${
                  isReorderTarget ? ' is-reorder-target' : ''
                }`}
                style={cardStyle}
                onPointerDown={(e) => handleCardPointerDown(img, idx, e)}
                onClick={(e) => {
                  if (suppressClickRef.current) return;
                  e.stopPropagation();
                  openLightbox(idx, e);
                }}
              >
                {src && (
                  <img
                    className="hmn-photo-card__img"
                    src={src}
                    alt={img.alt || 'note image'}
                    draggable={false}
                    loading="lazy"
                    onLoad={(e) => {
                      const el = e.currentTarget;
                      if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                        const r = el.naturalWidth / el.naturalHeight;
                        setAspectMap((prev) =>
                          prev[img.relPath] && Math.abs(prev[img.relPath]! - r) < 0.002
                            ? prev
                            : { ...prev, [img.relPath]: r },
                        );
                      }
                    }}
                  />
                )}
                <div className="hmn-photo-card__actions" onClick={(e) => e.stopPropagation()}>
                  {!readOnly && onPlacementChange && (isSingle || idx === 0) && (
                    <button
                      type="button"
                      className={`hmn-photo-card__act${isFloat ? ' is-active-wrap' : ''}`}
                      data-tip={NEXT_PLACEMENT_TIP[placement]}
                      aria-label={NEXT_PLACEMENT_TIP[placement]}
                      onClick={() => onPlacementChange(NEXT_PLACEMENT[placement])}
                    >
                      <WrapText size={11} strokeWidth={2.1} />
                    </button>
                  )}
                  <button
                    type="button"
                    className={`hmn-photo-card__act${isCopied ? ' is-copied' : ''}`}
                    data-tip={isCopied ? '已复制' : '复制图片'}
                    aria-label="复制图片"
                    onClick={(e) => handleCopyImage(img.relPath, e)}
                  >
                    {isCopied ? (
                      <Check size={11.5} strokeWidth={2.4} />
                    ) : (
                      <Copy size={11} strokeWidth={2.1} />
                    )}
                  </button>
                  <button
                    type="button"
                    className="hmn-photo-card__act"
                    data-tip="查看大图"
                    aria-label="查看大图"
                    onClick={(e) => openLightbox(idx, e)}
                  >
                    <Maximize2 size={11} strokeWidth={2.2} />
                  </button>
                  {!readOnly && onRemove && (
                    <button
                      type="button"
                      className="hmn-photo-card__act"
                      data-tip="移除图片"
                      aria-label="移除图片"
                      onClick={() => onRemove(img.relPath)}
                    >
                      <X size={11.5} strokeWidth={2.3} />
                    </button>
                  )}
                </div>
                {!readOnly && onResize && (isSingle || idx === images.length - 1) && (
                  <span
                    className="hmn-photo-resize"
                    data-tip="调整大小"
                    onPointerDown={handleResizePointerDown}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* 多图呼吸感底注条：纯文字刻度 + 轻巧的堆叠/平铺切换，与纸面墨字自然统一 */}
      {!isSingle && (
        <div className="hmn-photos__bar">
          <div className="hmn-photos__nav">
            {effectiveMode === 'stack' ? (
              <>
                <button
                  type="button"
                  className="hmn-photos__bar-btn"
                  aria-label="上一张"
                  onClick={() => stepStack(-1)}
                >
                  <ChevronLeft size={12} strokeWidth={2.1} />
                </button>
                <span className="hmn-photos__count">
                  {safeActive + 1} / {images.length}
                </span>
                <button
                  type="button"
                  className="hmn-photos__bar-btn"
                  aria-label="下一张"
                  onClick={() => stepStack(1)}
                >
                  <ChevronRight size={12} strokeWidth={2.1} />
                </button>
              </>
            ) : (
              <span className="hmn-photos__count">{images.length} 张图片</span>
            )}
          </div>
          <button
            type="button"
            className="hmn-photos__mode-btn"
            data-tip={effectiveMode === 'stack' ? '平铺显示' : '堆叠显示'}
            onClick={toggleMode}
          >
            {effectiveMode === 'stack' ? (
              <>
                <LayoutGrid size={11.5} strokeWidth={2} />
                <span>平铺</span>
              </>
            ) : (
              <>
                <Layers size={11.5} strokeWidth={2} />
                <span>堆叠</span>
              </>
            )}
          </button>
        </div>
      )}

      {/* 仅在拖出便签窗口粘贴至外部应用，或在多图平铺网内交换次序时展示极轻缩影 */}
      {dragGhost.active &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className={`hmn-photo-drag-ghost${dragGhost.outside ? ' is-outside' : ''}`}
            style={{ left: dragGhost.x, top: dragGhost.y }}
            aria-hidden="true"
          >
            {dragGhost.src && <img src={dragGhost.src} alt="" draggable={false} />}
            {dragGhost.outside && (
              <span className="hmn-photo-drag-ghost__tip">松手贴至外部应用</span>
            )}
          </div>,
          document.body,
        )}

      {/* 原生顶层 <dialog> 轻柔灯箱大图浏览（支持一键复制图片） */}
      <dialog
        ref={dialogRef}
        className="hmn-photo-lightbox"
        {...({ closedby: 'any' } as Record<string, string>)}
        onKeyDown={handleLightboxKeyDown}
        onCancel={(e) => {
          e.preventDefault();
          setLightboxIdx(null);
        }}
        onClick={(e) => {
          if (e.target === dialogRef.current) {
            setLightboxIdx(null);
          }
        }}
      >
        {lightboxSrc && lightboxItem && (
          <div className="hmn-photo-lightbox__frame">
            <img
              className="hmn-photo-lightbox__img"
              src={lightboxSrc}
              alt={lightboxItem.alt || 'note image'}
              draggable={false}
            />
            <div className="hmn-photo-lightbox__bar">
              {images.length > 1 && lightboxIdx !== null && (
                <div className="hmn-photo-lightbox__nav">
                  <button
                    type="button"
                    className="hmn-photo-lightbox__btn"
                    aria-label="上一张"
                    onClick={() => setLightboxIdx((lightboxIdx - 1 + images.length) % images.length)}
                  >
                    <ChevronLeft size={14} strokeWidth={2.2} />
                  </button>
                  <span className="hmn-photo-lightbox__count">
                    {lightboxIdx + 1} / {images.length}
                  </span>
                  <button
                    type="button"
                    className="hmn-photo-lightbox__btn"
                    aria-label="下一张"
                    onClick={() => setLightboxIdx((lightboxIdx + 1) % images.length)}
                  >
                    <ChevronRight size={14} strokeWidth={2.2} />
                  </button>
                </div>
              )}
              <button
                type="button"
                className="hmn-photo-lightbox__btn"
                data-tip={copiedPath === lightboxItem.relPath ? '已复制' : '复制图片'}
                aria-label="复制图片"
                onClick={(e) => handleCopyImage(lightboxItem.relPath, e)}
              >
                {copiedPath === lightboxItem.relPath ? (
                  <Check size={14} strokeWidth={2.4} />
                ) : (
                  <Copy size={13.5} strokeWidth={2.1} />
                )}
              </button>
              <button
                type="button"
                className="hmn-photo-lightbox__btn"
                aria-label="关闭预览"
                onClick={() => setLightboxIdx(null)}
              >
                <X size={14} strokeWidth={2.2} />
              </button>
            </div>
          </div>
        )}
      </dialog>
    </div>
  );
}
