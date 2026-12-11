// 基于 transitions-dev (16-tabs-sliding) 的 Apple 分段滑动胶囊控件。
// 首次绘制与容器 Resize 时禁用过渡直接定位，避免页面初次加载时胶囊从左侧飞入。

import { useLayoutEffect, useRef, useState } from 'react';

export interface SlidingTabOption<T extends string> {
  id: T;
  label: string;
}

interface SlidingTabsProps<T extends string> {
  options: SlidingTabOption<T>[];
  value: T;
  onChange: (value: T) => void;
  size?: 'sm' | 'md';
  ariaLabel?: string;
}

export function SlidingTabs<T extends string>({
  options,
  value,
  onChange,
  size = 'md',
  ariaLabel,
}: SlidingTabsProps<T>) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const btnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const mountedRef = useRef(false);
  const [pill, setPill] = useState<{
    left: number;
    width: number;
    ready: boolean;
    animate: boolean;
  }>({
    left: 0,
    width: 0,
    ready: false,
    animate: false,
  });

  useLayoutEffect(() => {
    const measure = (animate: boolean) => {
      const track = trackRef.current;
      const active = btnRefs.current.get(value);
      if (!track || !active) return;
      const tr = track.getBoundingClientRect();
      const ar = active.getBoundingClientRect();
      setPill({
        left: ar.left - tr.left,
        width: ar.width,
        ready: true,
        animate,
      });
    };

    measure(mountedRef.current);
    mountedRef.current = true;

    const ro = new ResizeObserver(() => measure(false));
    if (trackRef.current) ro.observe(trackRef.current);
    return () => ro.disconnect();
  }, [value, options]);

  return (
    <div
      ref={trackRef}
      className={`is-tabs is-tabs--${size}`}
      role="tablist"
      aria-label={ariaLabel}
    >
      {pill.ready && (
        <span
          className="is-tabs__thumb"
          data-animate={pill.animate}
          aria-hidden="true"
          style={{
            width: `${pill.width}px`,
            transform: `translate3d(${pill.left}px, 0, 0)`,
          }}
        />
      )}
      {options.map((opt) => {
        const active = opt.id === value;
        return (
          <button
            key={opt.id}
            ref={(el) => {
              if (el) btnRefs.current.set(opt.id, el);
              else btnRefs.current.delete(opt.id);
            }}
            type="button"
            role="tab"
            aria-selected={active}
            className="is-tabs__btn"
            data-active={active}
            onClick={() => onChange(opt.id)}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
