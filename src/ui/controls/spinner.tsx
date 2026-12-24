// 苹果 8 段辐条加载指示器（零 Radix / 零 Lucide / 零 BudouX 依赖），可供轻量浮窗直接引入。

import clsx from 'clsx';

/** 苹果那种 8 段辐条的加载指示器。 */
export function Spinner({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <span className={clsx('cn-spinner', className)} style={{ width: size, height: size }} role="progressbar">
      {Array.from({ length: 8 }, (_, i) => (
        <span key={i} style={{ transform: `rotate(${i * 45}deg)`, animationDelay: `${(i - 8) * 0.1}s` }} />
      ))}
    </span>
  );
}
