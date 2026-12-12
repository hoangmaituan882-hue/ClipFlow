// Tier 3 物理弹簧分段器：基于公共 `useSpring2D` (240Hz) 直接写 transform/width，
// 连续速点严格保持速度向量丝滑过弯，零 React 每帧重渲染，首帧 ResizeObserver 瞬定位无跳入。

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
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [target, setTarget] = useState<{ a: number; b: number } | null>(null);
  const hasSnappedRef = useRef(false);

  const measure = useCallback(() => {
    const wrap = wrapRef.current;
    const active = btnRefs.current[value];
    if (!wrap || !active) return;
    const wr = wrap.getBoundingClientRect();
    const ar = active.getBoundingClientRect();
    setTarget({ a: ar.left - wr.left, b: ar.width });
  }, [value]);

  useLayoutEffect(() => {
    measure();
    const wrap = wrapRef.current;
    if (!wrap || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [measure, options.length]);

  useSpring2D(target, FLUID_SPRING_PILL, hasSnappedRef.current, (left, width) => {
    const knob = knobRef.current;
    if (!knob) return;
    knob.style.transform = `translate3d(${left.toFixed(2)}px, 0, 0)`;
    knob.style.width = `${Math.max(0, width).toFixed(2)}px`;
    if (!hasSnappedRef.current && width > 0) {
      hasSnappedRef.current = true;
    }
  });

  return (
    <div ref={wrapRef} className="st-seg" role="tablist" aria-label={ariaLabel}>
      <span ref={knobRef} className="st-seg__knob" aria-hidden="true" />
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
    </div>
  );
}
