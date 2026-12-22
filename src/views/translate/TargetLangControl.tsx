// 目标语言选择器：支持在经典下拉列表与「中 / 英 / 日」可拖拽排序胶囊之间右键一键切换。
// 胶囊采用纯 Pointer Events + 直接 DOM transform（拖拽零逐帧 React 重渲染、零 HTML5 DnD 幽灵图）。

import './target-lang.css';

import clsx from 'clsx';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { isReducedMotion } from '@/lib/motion';
import type { QuickTargetLang, TranslateTargetMode } from '@/lib/types';
import { Select } from '@/ui/controls';

import {
  CAPSULE_DRAG_THRESHOLD_PX,
  clampDragDelta,
  computeDragTargetIndex,
  computeSiblingShift,
  reorderQuickTargets,
} from './targetLangModel';

interface DragSession {
  pointerId: number;
  lang: QuickTargetLang;
  fromIndex: number;
  startX: number;
  active: boolean;
  targetIndex: number;
  lastClampedDx: number;
  slotStride: number;
}

export function QuickTargetCapsule({
  order,
  activeValue,
  variant = 'toolbar',
  onSelect,
  onReorder,
  onContextToggle,
}: {
  order: readonly QuickTargetLang[];
  /** 当前高亮的胶囊语言（工具栏为当前翻译目标，设置页为首位默认目标） */
  activeValue: string;
  variant?: 'toolbar' | 'settings';
  onSelect: (lang: QuickTargetLang) => void;
  onReorder: (nextOrder: QuickTargetLang[]) => void;
  /** 在任意胶囊项上右键触发（切回下拉模式） */
  onContextToggle?: () => void;
}) {
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const pillRefs = useRef<Map<QuickTargetLang, HTMLButtonElement>>(new Map());
  const dragRef = useRef<DragSession | null>(null);
  const suppressClickRef = useRef(false);
  const skipNextThumbAnimRef = useRef(false);
  const measuredOnceRef = useRef(false);
  const settleAnimRef = useRef<Animation | null>(null);
  const pendingSettleRef = useRef<{ lang: QuickTargetLang; residual: number } | null>(null);

  const [thumb, setThumb] = useState<{ left: number; width: number; ready: boolean; animated: boolean }>({
    left: 0,
    width: 0,
    ready: false,
    animated: false,
  });

  const clearDragStyles = () => {
    const root = rootRef.current;
    if (root) delete root.dataset.dragging;
    for (const el of pillRefs.current.values()) {
      delete el.dataset.dragging;
      el.style.transform = '';
    }
  };

  const runSettleAnimation = (el: HTMLButtonElement | undefined, offsetPx: number) => {
    if (!el || Math.abs(offsetPx) < 0.5 || isReducedMotion()) return;
    settleAnimRef.current?.cancel();
    settleAnimRef.current = el.animate(
      [{ transform: `translate3d(${offsetPx}px, 0, 0)` }, { transform: 'translate3d(0, 0, 0)' }],
      { duration: 180, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
  };

  // 顺序变更落盘到 DOM 后，在同一帧内清掉拖拽临时样式并执行丝滑落位动画，彻底杜绝 1 帧回弹闪烁
  useLayoutEffect(() => {
    const pending = pendingSettleRef.current;
    if (!pending) return;
    pendingSettleRef.current = null;
    clearDragStyles();
    runSettleAnimation(pillRefs.current.get(pending.lang), pending.residual);
  }, [order]);

  // 测量高亮滑块位置
  useLayoutEffect(() => {
    const root = rootRef.current;
    const btn = pillRefs.current.get(activeValue as QuickTargetLang);
    if (!root || !btn) {
      setThumb((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    const measure = () => {
      const width = btn.offsetWidth;
      if (width <= 0) return;
      const skipAnim = skipNextThumbAnimRef.current;
      skipNextThumbAnimRef.current = false;
      const animated = measuredOnceRef.current && !skipAnim;
      measuredOnceRef.current = true;
      setThumb({ left: btn.offsetLeft, width, ready: true, animated });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    ro.observe(btn);
    return () => ro.disconnect();
  }, [activeValue, order]);

  useEffect(() => {
    return () => {
      settleAnimRef.current?.cancel();
    };
  }, []);

  const stopWindowDrag = (e: MouseEvent | PointerEvent) => {
    e.stopPropagation();
  };

  const handlePointerDown = (index: number, lang: QuickTargetLang) => (e: PointerEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    settleAnimRef.current?.cancel();
    settleAnimRef.current = null;
    suppressClickRef.current = false;

    const firstLang = order[0];
    const secondLang = order[1];
    const firstEl = firstLang ? pillRefs.current.get(firstLang) : undefined;
    const secondEl = secondLang ? pillRefs.current.get(secondLang) : undefined;
    const stride =
      firstEl && secondEl
        ? secondEl.getBoundingClientRect().left - firstEl.getBoundingClientRect().left
        : e.currentTarget.getBoundingClientRect().width;

    dragRef.current = {
      pointerId: e.pointerId,
      lang,
      fromIndex: index,
      startX: e.clientX,
      active: false,
      targetIndex: index,
      lastClampedDx: 0,
      slotStride: stride > 0 ? stride : 30,
    };

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // 忽略测试环境或已卸载节点
    }
  };

  const handlePointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;

    const rawDx = e.clientX - drag.startX;
    if (!drag.active) {
      if (Math.abs(rawDx) < CAPSULE_DRAG_THRESHOLD_PX) return;
      drag.active = true;
      suppressClickRef.current = true;
      if (rootRef.current) rootRef.current.dataset.dragging = 'true';
      e.currentTarget.dataset.dragging = 'true';
    }

    const clampedDx = clampDragDelta(rawDx, drag.fromIndex, drag.slotStride, order.length);
    drag.lastClampedDx = clampedDx;
    e.currentTarget.style.transform = `translate3d(${clampedDx}px, 0, 0)`;

    const nextTarget = computeDragTargetIndex(drag.fromIndex, clampedDx, drag.slotStride, order.length);
    if (nextTarget !== drag.targetIndex) {
      drag.targetIndex = nextTarget;
      for (let i = 0; i < order.length; i += 1) {
        if (i === drag.fromIndex) continue;
        const siblingLang = order[i];
        const sibling = siblingLang ? pillRefs.current.get(siblingLang) : undefined;
        if (!sibling) continue;
        const shift = computeSiblingShift(i, drag.fromIndex, nextTarget, drag.slotStride);
        sibling.style.transform = shift !== 0 ? `translate3d(${shift}px, 0, 0)` : '';
      }
    }
  };

  const finishDrag = (e: PointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;

    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // 忽略释放异常
      }
    }

    if (!drag.active) return;

    const movedEl = e.currentTarget;
    if (!cancelled && drag.targetIndex !== drag.fromIndex) {
      const nextOrder = reorderQuickTargets(order, drag.fromIndex, drag.targetIndex);
      const residual = drag.lastClampedDx - (drag.targetIndex - drag.fromIndex) * drag.slotStride;
      skipNextThumbAnimRef.current = true;
      pendingSettleRef.current = { lang: drag.lang, residual };
      flushSync(() => {
        onReorder(nextOrder);
      });
      // 若父组件未同步更新 order，兜底清理临时拖拽样式
      if (pendingSettleRef.current) {
        pendingSettleRef.current = null;
        clearDragStyles();
      }
      return;
    }

    const settleFrom = drag.lastClampedDx;
    clearDragStyles();
    if (!cancelled) {
      runSettleAnimation(movedEl, settleFrom);
    }
  };

  const handleKeyDown = (index: number, lang: QuickTargetLang) => (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const delta = e.key === 'ArrowLeft' ? -1 : 1;
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= order.length) return;
    e.preventDefault();
    if (e.altKey) {
      skipNextThumbAnimRef.current = true;
      onReorder(reorderQuickTargets(order, index, nextIdx));
      requestAnimationFrame(() => pillRefs.current.get(lang)?.focus());
      return;
    }
    const nextLang = order[nextIdx];
    if (!nextLang) return;
    onSelect(nextLang);
    pillRefs.current.get(nextLang)?.focus();
  };

  const handleContextMenu = (e: MouseEvent<HTMLElement>) => {
    if (!onContextToggle) return;
    e.preventDefault();
    e.stopPropagation();
    if (dragRef.current?.active) {
      dragRef.current = null;
      clearDragStyles();
    }
    onContextToggle();
  };

  return (
    <div
      ref={rootRef}
      className={clsx('tr-capsule', variant === 'settings' && 'tr-capsule--settings')}
      role="radiogroup"
      aria-label={t('translate.capsuleAria')}
      onMouseDown={stopWindowDrag}
      onPointerDown={stopWindowDrag}
      onContextMenu={handleContextMenu}
    >
      {thumb.ready && thumb.width > 0 && (
        <span
          aria-hidden="true"
          className={clsx('tr-capsule__thumb', thumb.animated && 'is-animated')}
          style={{ width: thumb.width, transform: `translate3d(${thumb.left}px, 0, 0)` }}
        />
      )}
      {order.map((lang, idx) => {
        const isActive = activeValue === lang;
        const isDefault = idx === 0;
        const fullName = t(`lang.${lang}`);
        const tooltip =
          variant === 'settings'
            ? isDefault
              ? t('translate.capsuleSettingsDefaultTip', { lang: fullName })
              : t('translate.capsuleSettingsItemTip', { lang: fullName })
            : isDefault
              ? t('translate.capsuleDefaultTip', { lang: fullName })
              : t('translate.capsuleItemTip', { lang: fullName });
        return (
          <button
            key={lang}
            ref={(el) => {
              if (el) pillRefs.current.set(lang, el);
              else pillRefs.current.delete(lang);
            }}
            type="button"
            role="radio"
            aria-checked={isActive}
            aria-label={fullName}
            data-active={isActive || undefined}
            data-default={isDefault || undefined}
            className="tr-capsule__pill"
            title={tooltip}
            onPointerDown={handlePointerDown(idx, lang)}
            onPointerMove={handlePointerMove}
            onPointerUp={(e) => finishDrag(e, false)}
            onPointerCancel={(e) => finishDrag(e, true)}
            onClick={(e) => {
              e.stopPropagation();
              if (suppressClickRef.current) {
                suppressClickRef.current = false;
                return;
              }
              onSelect(lang);
            }}
            onKeyDown={handleKeyDown(idx, lang)}
            onContextMenu={handleContextMenu}
          >
            {t(`translate.capsule.${lang}`)}
          </button>
        );
      })}
    </div>
  );
}

export function TargetLangControl({
  mode,
  value,
  quickTargets,
  options,
  width,
  onSelectDropdown,
  onSelectCapsule,
  onReorderCapsule,
  onToggleMode,
}: {
  mode: TranslateTargetMode;
  value: string;
  quickTargets: readonly QuickTargetLang[];
  options: { value: string; label: string }[];
  width?: number;
  onSelectDropdown: (lang: string) => void;
  onSelectCapsule: (lang: QuickTargetLang) => void;
  onReorderCapsule: (nextOrder: QuickTargetLang[]) => void;
  onToggleMode: (nextMode: TranslateTargetMode) => void;
}) {
  const { t } = useTranslation();
  const prevModeRef = useRef<TranslateTargetMode>(mode);
  const [swapping, setSwapping] = useState(false);

  useEffect(() => {
    if (prevModeRef.current === mode) return;
    prevModeRef.current = mode;
    setSwapping(true);
    const timer = window.setTimeout(() => setSwapping(false), 180);
    return () => window.clearTimeout(timer);
  }, [mode]);

  if (mode === 'capsule') {
    return (
      <span className={clsx('tr-target-wrap', swapping && 'is-swapping')}>
        <QuickTargetCapsule
          order={quickTargets}
          activeValue={value}
          variant="toolbar"
          onSelect={onSelectCapsule}
          onReorder={onReorderCapsule}
          onContextToggle={() => onToggleMode('dropdown')}
        />
      </span>
    );
  }

  return (
    <span className={clsx('tr-target-wrap', swapping && 'is-swapping')}>
      <Select
        value={value}
        width={width}
        options={options}
        title={t('translate.dropdownRightClickHint')}
        onChange={onSelectDropdown}
        onTriggerContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onToggleMode('capsule');
        }}
      />
    </span>
  );
}
