// 基于 transitions-dev (34-text-swap-soft) 的柔和数字/文案原位模糊淡切组件。
// 数值变化时在原位进行 180ms 轻微柔焦过渡，保持 tabular-nums 零布局抖动。

import { useEffect, useRef, useState } from 'react';

interface SoftSwapTextProps {
  value: string | number;
  className?: string;
}

export function SoftSwapText({ value, className }: SoftSwapTextProps) {
  const next = String(value);
  const [shown, setShown] = useState(next);
  const [leaving, setLeaving] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (next === shown) return;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    setLeaving(shown);
    setShown(next);
    timerRef.current = window.setTimeout(() => {
      setLeaving(null);
      timerRef.current = null;
    }, 160);
  }, [next, shown]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  return (
    <span className={`is-swap ${className ?? ''}`}>
      {leaving !== null && (
        <span className="is-swap__out" aria-hidden="true">
          {leaving}
        </span>
      )}
      <span key={shown} className={leaving !== null ? 'is-swap__in' : 'is-swap__static'}>
        {shown}
      </span>
    </span>
  );
}
