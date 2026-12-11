// 屏幕右下角的轻提示窗口（规格 06 §4.7）：鼠标穿透、不抢焦点、不进通知中心。
// 多个提示垂直堆叠，新的在下方；全部消失后把窗口藏起来。

import clsx from 'clsx';
import { CheckCircle2, Info, XCircle } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useEvent } from '@/lib/events';
import { system } from '@/lib/ipc';
import { captureFlipRects, getCurveForKind, playFlipRects, useMotionStore } from '@/lib/motion';
import type { ToastPayload } from '@/lib/types';
import { toastStay } from '@/lib/toast';

interface Item extends ToastPayload {
  id: number;
  leaving: boolean;
}

const icons = { success: CheckCircle2, error: XCircle, info: Info };

export default function ToastView() {
  const [items, setItems] = useState<Item[]>([]);
  const seq = useRef(0);
  const stackRef = useRef<HTMLDivElement>(null);
  const prevRectsRef = useRef<Map<string, DOMRect>>(new Map());

  useEvent('toast', (p) => {
    const id = ++seq.current;
    setItems((list) => [...list.filter((i) => !i.leaving).slice(-3), { ...p, id, leaving: false }]);
    const stay = toastStay(p.kind, p.message);
    window.setTimeout(() => {
      setItems((list) => list.map((i) => (i.id === id ? { ...i, leaving: true } : i)));
      const { config, playbackRate } = useMotionStore.getState();
      const exitMs = Math.max(120, Math.round((150 * config.toastSpeed) / playbackRate));
      window.setTimeout(() => setItems((list) => list.filter((i) => i.id !== id)), exitMs + 20);
    }, stay);
  });

  useLayoutEffect(() => {
    const container = stackRef.current;
    if (prevRectsRef.current.size > 0 && container) {
      const { config, playbackRate } = useMotionStore.getState();
      const curve = getCurveForKind('toast', config, playbackRate);
      playFlipRects(container, prevRectsRef.current, {
        duration: curve.durationMs,
        easing: curve.css,
      });
    }
    prevRectsRef.current = captureFlipRects(container);
  }, [items]);

  useEffect(() => {
    if (items.length === 0 && seq.current > 0) void system.hideToast();
  }, [items.length]);

  return (
    <div ref={stackRef} className="toast-stack">
      {items.map((item) => {
        const Icon = icons[item.kind];
        return (
          <div
            key={item.id}
            data-flip-key={String(item.id)}
            className={clsx('cn-toast cn-glass', `cn-toast--${item.kind}`)}
            data-leaving={item.leaving || undefined}
          >
            <Icon size={16} strokeWidth={1.5} />
            <span>{item.message}</span>
          </div>
        );
      })}
      <style>{`
        html[data-view='toast'], html[data-view='toast'] body { background: transparent !important; }
        .toast-stack { position: fixed; right: 8px; bottom: 8px; left: 8px; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
        .toast-stack .cn-toast { box-shadow: var(--cn-shadow-md), 0 0 0 0.5px var(--cn-separator); }
      `}</style>
    </div>
  );
}
