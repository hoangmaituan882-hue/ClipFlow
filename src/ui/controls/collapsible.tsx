// 通用展开/折叠容器（零 Radix / 零 Lucide / 零 BudouX 依赖），可供右键菜单等轻量浮窗直接按需引入。

import clsx from 'clsx';
import { useEffect, useRef, type ReactNode } from 'react';

/** 通用 2g 展开/折叠容器：平滑过渡高度联动下方内容，折叠时自动禁止焦点落入隐藏区域。 */
export function Collapsible({
  open,
  className,
  innerClassName,
  children,
}: {
  open: boolean;
  className?: string;
  innerClassName?: string;
  children: ReactNode;
}) {
  const innerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = innerRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (el) el.inert = !open;
  }, [open]);

  return (
    <div className={clsx('cn-collapse', className)} data-open={open ? 'true' : 'false'}>
      <div ref={innerRef} className={clsx('cn-collapse__inner', innerClassName)} aria-hidden={!open}>
        {children}
      </div>
    </div>
  );
}
