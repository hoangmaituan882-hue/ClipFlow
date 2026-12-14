// Tier 3 物理弹簧分段器：基于公共 `useSpring2D` (240Hz) 直接驱动 `clip-path: inset(...)`，
// 全程零 width 回流、零 React 每帧重渲染，并配合同位前景层实现滑块扫过文字的无缝变色。

import { useCallback, useLayoutEffect, useRef, useState } from 'react';

import { FLUID_SPRING_PILL, useSpring2D } from '@/lib/fluidSpring';

export interface SegOption<T extends string> {
  value: T;
  label: string;
}

export function ScreenTimeSegmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
}: {
  options: SegOption<T>[];
  value: T;
  onChange: (next: T) => void;
  ariaLabel?: string;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const knobRef = useRef<HTMLSpanElement | null>(null);
  const activeLayerRef = useRef<HTMLDivElement | null>(null);
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [target, setTarget] = useState<{ a: number; b: number } | null>(null);
  const hasSnappedRef = useRef(false);

  const measure = useCallback(() => {
    const wrap = wrapRef.current;
    const active = btnRefs.current[value];
    if (!wrap || !active) return;
    const wr = wrap.getBoundingClientRect();
    const ar = active.getBoundingClientRect();
    const pad = 2;
    const leftInset = Math.max(0, ar.left - (wr.left + pad));
    const rightInset = Math.max(0, wr.right - pad - ar.right);
    setTarget({ a: leftInset, b: rightInset });
  }, [value]);

  useLayoutEffect(() => {
    measure();
    const wrap = wrapRef.current;
    if (!wrap || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [measure, options.length]);

  useSpring2D(target, FLUID_SPRING_PILL, hasSnappedRef.current, (leftInset, rightInset) => {
    const l = Math.max(0, leftInset).toFixed(2);
    const r = Math.max(0, rightInset).toFixed(2);
    const clip = `inset(0px ${r}px 0px ${l}px round 999px)`;
    if (knobRef.current) {
      knobRef.current.style.clipPath = clip;
    }
    if (activeLayerRef.current) {
      activeLayerRef.current.style.clipPath = clip;
    }
    if (!hasSnappedRef.current) {
      hasSnappedRef.current = true;
    }
  });

  return (
    <div ref={wrapRef} className="st-seg" role="tablist" aria-label={ariaLabel}>
      <span className="st-seg__knob-shadow" aria-hidden="true">
        <span ref={knobRef} className="st-seg__knob" />
      </span>
      {options.map((opt) => (
        <button
          key={opt.value}
          ref={(el) => {
            btnRefs.current[opt.value] = el;
          }}
          type="button"
          role="tab"
          aria-selected={value === opt.value}
          data-active={value === opt.value}
          className="st-seg__btn"
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
      <div ref={activeLayerRef} className="st-seg__active-layer" aria-hidden="true">
        {options.map((opt) => (
          <span key={opt.value} className="st-seg__btn st-seg__btn--overlay">
            {opt.label}
          </span>
        ))}
      </div>
    </div>
  );
}
