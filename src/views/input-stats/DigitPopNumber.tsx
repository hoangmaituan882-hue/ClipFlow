// 基于 transitions-dev (02-number-pop-in) 的逐位数字柔和弹入组件。
// 相同前缀字符标记 data-same 保持静止，仅发生变化的末尾数字带 2px 柔焦与弹性微位移进入。

import { useEffect, useRef, useState } from 'react';

interface DigitPopNumberProps {
  value: string | number;
  className?: string;
}

export function DigitPopNumber({ value, className }: DigitPopNumberProps) {
  const text = String(value);
  const prevRef = useRef(text);
  const [state, setState] = useState<{
    text: string;
    sameCount: number;
    seq: number;
    dir: 1 | -1;
  }>({
    text,
    sameCount: text.length,
    seq: 0,
    dir: 1,
  });

  useEffect(() => {
    const prev = prevRef.current;
    if (prev === text) return;
    let same = 0;
    while (same < prev.length && same < text.length && prev[same] === text[same]) {
      same += 1;
    }
    const prevNum = Number(prev.replace(/[^0-9.-]/g, ''));
    const nextNum = Number(text.replace(/[^0-9.-]/g, ''));
    const dir: 1 | -1 =
      Number.isFinite(prevNum) && Number.isFinite(nextNum) && nextNum < prevNum ? -1 : 1;
    prevRef.current = text;
    setState((cur) => ({
      text,
      sameCount: same,
      seq: cur.seq + 1,
      dir,
    }));
  }, [text]);

  const chars = state.text.split('');
  const animating = state.seq > 0;

  return (
    <span
      className={`is-digits ${className ?? ''}`}
      style={{ '--is-digit-dir': state.dir } as React.CSSProperties}
    >
      {chars.map((ch, i) => {
        const isSame = !animating || i < state.sameCount;
        const stagger =
          !isSame && i === chars.length - 1
            ? '2'
            : !isSame && i === chars.length - 2
              ? '1'
              : undefined;
        return (
          <span
            key={isSame ? `s-${i}-${ch}` : `d-${state.seq}-${i}-${ch}`}
            className="is-digit"
            data-same={isSame ? '' : undefined}
            data-stagger={stagger}
          >
            {ch}
          </span>
        );
      })}
    </span>
  );
}
