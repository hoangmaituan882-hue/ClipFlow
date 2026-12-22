// 轻量化全局宿主（零 Radix UI / 零 BudouX 依赖，安全放进入口 chunk）：
// - Tooltip：直接注入 data-tip / data-tip-kbd / data-tip-side 交由单一 GlobalTooltip 渲染，消除数十个 Radix Portal 树
// - confirmDialog / promptDialog + 懒加载 DialogHost（首次弹窗时才按需加载 Radix Dialog 与 BudouX）
// - notify + Toaster（窗口内轻提示）

import clsx from 'clsx';
import { CheckCircle2, Info, XCircle } from 'lucide-react';
import {
  cloneElement,
  isValidElement,
  lazy,
  Suspense,
  useLayoutEffect,
  useRef,
  type ReactElement,
  type ReactNode,
} from 'react';
import { create } from 'zustand';

import { captureFlipRects, getCurveForKind, playFlipRects, useMotionStore } from '@/lib/motion';
import { shortcutLabel } from '@/lib/platform';
import { toastStay } from '@/lib/toast';

// ───────────────────────── Tooltip（直通 GlobalTooltip） ─────────────────────────

export function TooltipProvider({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

export function Tooltip({
  content,
  shortcut,
  side = 'bottom',
  children,
}: {
  content: ReactNode;
  shortcut?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  children: ReactNode;
}) {
  if (!isValidElement(children)) return <>{children}</>;
  const tipText = typeof content === 'string' || typeof content === 'number' ? String(content) : '';
  if (!tipText) return children;
  const props: Record<string, unknown> = {
    'data-tip': tipText,
    'data-tip-side': side === 'top' ? 'top' : 'bottom',
  };
  if (shortcut) {
    props['data-tip-kbd'] = shortcutLabel(shortcut);
  }
  return cloneElement(children as ReactElement<Record<string, unknown>>, props);
}

// ───────────────────────── 对话框状态与按需宿主 ─────────────────────────

export interface DialogRequest {
  kind: 'confirm' | 'prompt';
  title: string;
  body?: string;
  confirmLabel?: string;
  danger?: boolean;
  initial?: string;
  placeholder?: string;
  resolve: (value: string | boolean | null) => void;
}

export const useDialogStore = create<{ request: DialogRequest | null }>(() => ({ request: null }));

export function confirmDialog(opts: {
  title: string;
  body?: string;
  confirmLabel?: string;
  danger?: boolean;
}): Promise<boolean> {
  return new Promise((resolve) => {
    useDialogStore.setState({
      request: { kind: 'confirm', ...opts, resolve: (v) => resolve(v === true) },
    });
  });
}

export function promptDialog(opts: {
  title: string;
  initial?: string;
  placeholder?: string;
  confirmLabel?: string;
}): Promise<string | null> {
  return new Promise((resolve) => {
    useDialogStore.setState({
      request: { kind: 'prompt', ...opts, resolve: (v) => resolve(typeof v === 'string' ? v : null) },
    });
  });
}

const LazyDialogHostImpl = lazy(() =>
  import('./DialogHostImpl').then((m) => ({ default: m.DialogHostImpl })),
);

export function DialogHost() {
  const request = useDialogStore((s) => s.request);
  const everOpenedRef = useRef(false);
  if (request) everOpenedRef.current = true;
  if (!everOpenedRef.current) return null;
  return (
    <Suspense fallback={null}>
      <LazyDialogHostImpl />
    </Suspense>
  );
}

// ───────────────────────── 窗口内 toast ─────────────────────────

interface ToastItem {
  id: number;
  kind: 'success' | 'error' | 'info';
  message: string;
  leaving?: boolean;
}

const useToastStore = create<{ toasts: ToastItem[] }>(() => ({ toasts: [] }));
let toastSeq = 0;

function push(kind: ToastItem['kind'], message: string) {
  const id = ++toastSeq;
  useToastStore.setState((s) => ({ toasts: [...s.toasts.slice(-3), { id, kind, message }] }));
  const stay = toastStay(kind, message);
  setTimeout(() => {
    useToastStore.setState((s) => ({ toasts: s.toasts.map((t) => (t.id === id ? { ...t, leaving: true } : t)) }));
    const { config, playbackRate } = useMotionStore.getState();
    const exitMs = Math.max(120, Math.round((150 * config.toastSpeed) / playbackRate));
    setTimeout(() => useToastStore.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), exitMs + 20);
  }, stay);
}

export const notify = {
  success: (m: string) => push('success', m),
  error: (m: unknown) => push('error', m instanceof Error ? m.message : String(m)),
  info: (m: string) => push('info', m),
};

const toastIcons = { success: CheckCircle2, error: XCircle, info: Info };

export function Toaster() {
  const toasts = useToastStore((s) => s.toasts);
  const listRef = useRef<HTMLDivElement>(null);
  const prevRectsRef = useRef<Map<string, DOMRect>>(new Map());

  useLayoutEffect(() => {
    const container = listRef.current;
    if (prevRectsRef.current.size > 0 && container) {
      const { config, playbackRate } = useMotionStore.getState();
      const curve = getCurveForKind('toast', config, playbackRate);
      playFlipRects(container, prevRectsRef.current, {
        duration: curve.durationMs,
        easing: curve.css,
      });
    }
    prevRectsRef.current = captureFlipRects(container);
  }, [toasts]);

  return (
    <div ref={listRef} className="cn-toaster" aria-live="polite">
      {toasts.map((t) => {
        const ToastIcon = toastIcons[t.kind];
        return (
          <div
            key={t.id}
            data-flip-key={String(t.id)}
            className={clsx('cn-toast cn-glass', `cn-toast--${t.kind}`)}
            data-leaving={t.leaving || undefined}
          >
            <ToastIcon size={16} strokeWidth={1.75} className="cn-icon" aria-hidden />
            <span>{t.message}</span>
          </div>
        );
      })}
    </div>
  );
}
