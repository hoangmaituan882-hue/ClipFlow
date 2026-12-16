import { Check, RotateCw, Trash2, X } from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { assetUrl } from '@/lib/platform';
import type { NoteStickerConfig, NoteStickerFrame } from '@/lib/types';

import { computeStickerLayout, getBuiltinSticker, normalizeSticker } from './noteStickers';

export const NoteStickerThumb = memo(function NoteStickerThumb({
  source = 'builtin',
  assetId,
  size = 24,
  outline = false,
  frame = 'none',
  className,
}: {
  source?: 'builtin' | 'asset';
  assetId: string;
  size?: number;
  outline?: boolean;
  frame?: NoteStickerFrame;
  className?: string;
}) {
  if (source === 'asset') {
    const frameClass =
      frame === 'polaroid'
        ? ' is-frame-polaroid'
        : frame === 'circle'
          ? ' is-frame-circle'
          : '';
    return (
      <span
        className={`hmn-sticker-img-wrap${outline && frame === 'none' ? ' has-outline' : ''}${frameClass}${className ? ` ${className}` : ''}`}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <img
          src={assetUrl(`notes/stickers/${assetId}.png`)}
          alt=""
          draggable={false}
          className="hmn-sticker-img"
        />
      </span>
    );
  }
  const sticker = getBuiltinSticker(assetId);
  if (!sticker) return null;
  return (
    <svg
      width={size}
      height={size}
      viewBox={sticker.viewBox}
      className={`hmn-sticker-svg${outline ? ' has-outline' : ''}${className ? ` ${className}` : ''}`}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: sticker.svg }}
    />
  );
});

export interface NoteStickerLayerProps {
  sticker: NoteStickerConfig | null | undefined;
  editing?: boolean;
  onDraftChange?: (next: NoteStickerConfig) => void;
  onCommitEdit?: (next: NoteStickerConfig | null) => void;
  onCancelEdit?: () => void;
}

export function NoteStickerLayer({
  sticker,
  editing = false,
  onDraftChange,
  onCommitEdit,
  onCancelEdit,
}: NoteStickerLayerProps) {
  const { t } = useTranslation();
  const hostRef = useRef<HTMLDivElement>(null);
  const [boxSize, setBoxSize] = useState({ w: 0, h: 0 });
  const dragModeRef = useRef<
    | null
    | {
        kind: 'move' | 'scale' | 'rotate';
        startX: number;
        startY: number;
        initial: NoteStickerConfig;
        centerX: number;
        centerY: number;
      }
  >(null);

  const norm = normalizeSticker(sticker);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      setBoxSize((prev) =>
        Math.abs(prev.w - rect.width) < 1 && Math.abs(prev.h - rect.height) < 1
          ? prev
          : { w: rect.width, h: rect.height },
      );
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 编辑态支持方向键微调位置（Shift 为精细步进）
  useEffect(() => {
    if (!editing || !norm || !onDraftChange) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const step = e.shiftKey ? 0.01 : 0.03;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        onDraftChange({ ...norm, offsetX: Math.max(-0.45, +(norm.offsetX - step).toFixed(3)) });
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        onDraftChange({ ...norm, offsetX: Math.min(0.45, +(norm.offsetX + step).toFixed(3)) });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        onDraftChange({ ...norm, offsetY: Math.max(-0.45, +(norm.offsetY - step).toFixed(3)) });
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        onDraftChange({ ...norm, offsetY: Math.min(0.45, +(norm.offsetY + step).toFixed(3)) });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        onCommitEdit?.(norm);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        onCancelEdit?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editing, norm, onCancelEdit, onCommitEdit, onDraftChange]);

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragModeRef.current;
      if (!drag || !onDraftChange || !hostRef.current) return;
      const rect = hostRef.current.getBoundingClientRect();
      const shortSide = Math.max(120, Math.min(rect.width, rect.height));
      if (drag.kind === 'move') {
        const dx = e.clientX - drag.startX;
        const dy = e.clientY - drag.startY;
        const initBox = computeStickerLayout(drag.initial, rect.width, rect.height);
        const cx = initBox.leftPx + initBox.sizePx / 2 + dx;
        const cy = initBox.topPx + initBox.sizePx / 2 + dy;
        // 自动吸附到最近四角
        const anchor: NoteStickerConfig['anchor'] =
          cy < rect.height / 2
            ? cx < rect.width / 2
              ? 'tl'
              : 'tr'
            : cx < rect.width / 2
              ? 'bl'
              : 'br';
        const margin = shortSide < 200 ? 10 : 12;
        const baseX = anchor === 'tl' || anchor === 'bl' ? margin : rect.width - margin - initBox.sizePx;
        const baseY = anchor === 'tl' || anchor === 'tr' ? margin : rect.height - margin - initBox.sizePx;
        const targetLeft = cx - initBox.sizePx / 2;
        const targetTop = cy - initBox.sizePx / 2;
        const offsetX = Math.max(-0.45, Math.min(0.45, +((targetLeft - baseX) / shortSide).toFixed(3)));
        const offsetY = Math.max(-0.45, Math.min(0.45, +((targetTop - baseY) / shortSide).toFixed(3)));
        onDraftChange({ ...drag.initial, anchor, offsetX, offsetY });
      } else if (drag.kind === 'scale') {
        const d = (e.clientX - drag.startX + (e.clientY - drag.startY)) / (2 * shortSide);
        const scale = Math.max(0.16, Math.min(0.48, +(drag.initial.scale + d).toFixed(3)));
        onDraftChange({ ...drag.initial, scale });
      } else if (drag.kind === 'rotate') {
        const angle =
          (Math.atan2(e.clientY - drag.centerY, e.clientX - drag.centerX) * 180) / Math.PI + 90;
        const clamped = Math.max(-180, Math.min(180, Math.round(angle)));
        onDraftChange({ ...drag.initial, rotation: clamped });
      }
    },
    [onDraftChange],
  );

  const handlePointerUp = useCallback(() => {
    dragModeRef.current = null;
  }, []);

  if (!norm) {
    return <div ref={hostRef} className="hmn-sticker-layer" aria-hidden="true" />;
  }

  const layout =
    boxSize.w > 0 && boxSize.h > 0
      ? computeStickerLayout(norm, boxSize.w, boxSize.h)
      : { visible: false, sizePx: 0, leftPx: 0, topPx: 0 };

  return (
    <div
      ref={hostRef}
      className={`hmn-sticker-layer${editing ? ' is-editing' : ''}`}
      onPointerMove={editing ? handlePointerMove : undefined}
      onPointerUp={editing ? handlePointerUp : undefined}
      onPointerCancel={editing ? handlePointerUp : undefined}
    >
      {layout.visible && (
        <div
          className={`hmn-sticker-node${editing ? ' is-editing' : ''}`}
          style={{
            left: layout.leftPx,
            top: layout.topPx,
            width: layout.sizePx,
            height: layout.sizePx,
            opacity: norm.opacity,
            transform: `rotate(${norm.rotation}deg)`,
          }}
          onPointerDown={
            editing
              ? (e) => {
                  e.stopPropagation();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  dragModeRef.current = {
                    kind: 'move',
                    startX: e.clientX,
                    startY: e.clientY,
                    initial: norm,
                    centerX: 0,
                    centerY: 0,
                  };
                }
              : undefined
          }
        >
          <NoteStickerThumb
            source={norm.source}
            assetId={norm.assetId}
            size={layout.sizePx}
            outline={norm.outline}
            frame={norm.frame}
          />
          {editing && (
            <>
              <button
                type="button"
                className="hmn-sticker-handle hmn-sticker-handle--rotate"
                aria-label={t('notes.sticker.rotate')}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  const r = e.currentTarget.parentElement?.getBoundingClientRect();
                  dragModeRef.current = {
                    kind: 'rotate',
                    startX: e.clientX,
                    startY: e.clientY,
                    initial: norm,
                    centerX: r ? r.left + r.width / 2 : e.clientX,
                    centerY: r ? r.top + r.height / 2 : e.clientY,
                  };
                }}
              >
                <RotateCw size={10} />
              </button>
              <button
                type="button"
                className="hmn-sticker-handle hmn-sticker-handle--scale"
                aria-label={t('notes.sticker.scale')}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  dragModeRef.current = {
                    kind: 'scale',
                    startX: e.clientX,
                    startY: e.clientY,
                    initial: norm,
                    centerX: 0,
                    centerY: 0,
                  };
                }}
              />
            </>
          )}
        </div>
      )}

      {editing && (
        <div
          className="hmn-sticker-edit-bar"
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="hmn-sticker-bar-btn"
            title={t('notes.sticker.remove')}
            onClick={() => onCommitEdit?.(null)}
          >
            <Trash2 size={12} />
          </button>
          <button
            type="button"
            className="hmn-sticker-bar-btn"
            title={t('common.cancel')}
            onClick={() => onCancelEdit?.()}
          >
            <X size={12} />
          </button>
          <button
            type="button"
            className="hmn-sticker-bar-btn is-primary"
            onClick={() => onCommitEdit?.(norm)}
          >
            <Check size={12} /> {t('notes.sticker.done')}
          </button>
        </div>
      )}
    </div>
  );
}
