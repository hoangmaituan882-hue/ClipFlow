// 基础控件（规格 06 §4）。图标统一 Lucide，线宽 1.5px（Lucide 默认 2px 太粗不像苹果）。

import clsx from 'clsx';
import { Search, X, type LucideIcon } from 'lucide-react';
import {
  forwardRef,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type InputHTMLAttributes,
  type ReactNode,
} from 'react';

import { isReducedMotion } from '@/lib/motion';
import { keyLabel } from '@/lib/platform';
import { renderChineseBreaks, zhHeadingProps } from '@/lib/typography';

import { Spinner } from './controls/spinner';

export { Collapsible } from './controls/collapsible';
export { Select, Slider, Switch } from './controls/radix';
export { Spinner };

export function Icon({ icon: C, size = 16, className }: { icon: LucideIcon; size?: number; className?: string }) {
  return <C size={size} strokeWidth={1.5} absoluteStrokeWidth className={className} aria-hidden />;
}

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'outline' | 'danger';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
  icon?: LucideIcon;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', loading, icon, className, children, disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      className={clsx('cn-btn', `cn-btn--${variant}`, size !== 'md' && `cn-btn--${size}`, className)}
      disabled={disabled || loading}
      {...rest}
    >
      <span className={clsx('cn-btn__inner', loading && 'cn-btn__label--hidden')} style={{ display: 'contents' }}>
        {icon && <Icon icon={icon} size={size === 'lg' ? 16 : 14} />}
        {children}
      </span>
      {loading && (
        <span className="cn-btn__spinner">
          <Spinner size={14} />
        </span>
      )}
    </button>
  );
});

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  label: string;
  size?: 'sm' | 'md' | 'lg';
  active?: boolean;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon, label, size = 'md', active, className, ...rest },
  ref,
) {
  const iconSize = size === 'sm' ? 14 : size === 'lg' ? 18 : 16;
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      data-active={active || undefined}
      className={clsx('cn-icon-btn', size !== 'md' && `cn-icon-btn--${size}`, className)}
      {...rest}
    >
      <Icon icon={icon} size={iconSize} />
    </button>
  );
});

export const TextField = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { leading?: ReactNode }>(
  function TextField({ leading, className, ...rest }, ref) {
    return (
      <label className={clsx('cn-field', className)}>
        {leading && <span className="cn-field__icon">{leading}</span>}
        <input ref={ref} spellCheck={false} autoComplete="off" {...rest} />
      </label>
    );
  },
);

export const SearchField = forwardRef<
  HTMLInputElement,
  Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> & { value: string; onChange: (v: string) => void }
>(function SearchField({ value, onChange, className, ...rest }, ref) {
  return (
    <label className={clsx('cn-field', className)}>
      <span className="cn-field__icon">
        <Icon icon={Search} size={14} />
      </span>
      <input
        ref={ref}
        type="text"
        spellCheck={false}
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        {...rest}
      />
      {value && (
        <button type="button" className="cn-field__clear" aria-label="clear" onClick={() => onChange('')}>
          <X size={10} strokeWidth={2.5} />
        </button>
      )}
    </label>
  );
});

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  className,
  'aria-label': ariaLabel,
}: {
  value: T;
  options: { value: T; label: ReactNode }[];
  onChange: (v: T) => void;
  className?: string;
  'aria-label'?: string;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Map<T, HTMLButtonElement>>(new Map());
  const measuredOnceRef = useRef(false);
  const [thumb, setThumb] = useState<{ left: number; width: number; ready: boolean; animated: boolean }>({
    left: 0,
    width: 0,
    ready: false,
    animated: false,
  });

  useLayoutEffect(() => {
    const root = rootRef.current;
    const btn = btnRefs.current.get(value);
    if (!root || !btn) return;
    const measure = () => {
      const w = btn.offsetWidth;
      if (w <= 0) return;
      const animated = measuredOnceRef.current;
      measuredOnceRef.current = true;
      setThumb({ left: btn.offsetLeft, width: w, ready: true, animated });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    ro.observe(btn);
    return () => ro.disconnect();
  }, [value, options]);

  return (
    <div ref={rootRef} className={clsx('cn-segmented', className)} role="radiogroup" aria-label={ariaLabel}>
      {thumb.ready && thumb.width > 0 && (
        <span
          aria-hidden="true"
          className={clsx('cn-segmented__thumb', thumb.animated && 'is-animated')}
          style={{ width: thumb.width, transform: `translateX(${thumb.left}px)` }}
        />
      )}
      {options.map((o) => (
        <button
          key={o.value}
          ref={(el) => {
            if (el) btnRefs.current.set(o.value, el);
            else btnRefs.current.delete(o.value);
          }}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          data-active={o.value === value}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** 卡片内容尺寸变化平滑过渡容器（ResizeObserver 驱动，静止时回归 height: auto 不裁切阴影与焦点环）。 */
export function AutoHeight({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const outerRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const lastHeightRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner || typeof ResizeObserver === 'undefined') return;

    const release = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      outer.style.height = '';
      outer.classList.remove('is-resizing');
    };

    const onEnd = (e: TransitionEvent) => {
      if (e.target === outer && e.propertyName === 'height') release();
    };
    outer.addEventListener('transitionend', onEnd);

    const ro = new ResizeObserver(() => {
      const next = Math.round(inner.getBoundingClientRect().height);
      if (next <= 0) return;
      const prev = lastHeightRef.current;
      lastHeightRef.current = next;
      if (prev === null || Math.abs(next - prev) < 2 || isReducedMotion()) {
        release();
        return;
      }
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      const curDisplayed = Math.round(outer.getBoundingClientRect().height);
      outer.classList.add('is-resizing');
      outer.style.height = `${curDisplayed > 0 ? curDisplayed : prev}px`;
      void outer.offsetHeight;
      outer.style.height = `${next}px`;
      timerRef.current = window.setTimeout(release, 360);
    });
    ro.observe(inner);

    return () => {
      ro.disconnect();
      outer.removeEventListener('transitionend', onEnd);
      release();
    };
  }, []);

  return (
    <div ref={outerRef} className={clsx('cn-auto-height', className)}>
      <div ref={innerRef} className="cn-auto-height__inner">
        {children}
      </div>
    </div>
  );
}

/**
 * 数值与短标签平滑过渡（零外部依赖，兼容双 reduced-motion 守卫）：
 * - `variant="pop"`：共享前后缀保持静止，仅变化字符位微模糊弹入（适合核心大数字与计数）；
 * - `variant="soft"`：原位交叉微模糊替换并缓动宽度，适合多卡联动切换（日/周/月/拖选）不跳动。
 */
export function AnimatedValue({
  value,
  variant = 'soft',
  align = 'start',
  className,
  style,
}: {
  value: string;
  variant?: 'pop' | 'soft';
  align?: 'start' | 'center' | 'end';
  className?: string;
  style?: CSSProperties;
}) {
  if (variant === 'pop') {
    return <PopAnimatedValue value={value} className={className} style={style} />;
  }
  return <SoftAnimatedValue value={value} align={align} className={className} style={style} />;
}

function PopAnimatedValue({
  value,
  className,
  style,
}: {
  value: string;
  className?: string;
  style?: CSSProperties;
}) {
  const prevRef = useRef<string>(value);
  const seqRef = useRef(0);
  const [diff, setDiff] = useState<{ prefix: number; changeEnd: number; seq: number }>({
    prefix: value.length,
    changeEnd: value.length,
    seq: 0,
  });

  useLayoutEffect(() => {
    const prev = prevRef.current;
    if (prev === value) return;
    prevRef.current = value;
    if (isReducedMotion()) {
      setDiff({ prefix: value.length, changeEnd: value.length, seq: seqRef.current });
      return;
    }
    const prevChars = Array.from(prev);
    const nextChars = Array.from(value);
    let prefix = 0;
    while (prefix < prevChars.length && prefix < nextChars.length && prevChars[prefix] === nextChars[prefix]) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < prevChars.length - prefix &&
      suffix < nextChars.length - prefix &&
      prevChars[prevChars.length - 1 - suffix] === nextChars[nextChars.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    let changeEnd = nextChars.length - suffix;
    if (prefix >= changeEnd && nextChars.length > 0) {
      prefix = Math.max(0, changeEnd - 1);
      changeEnd = Math.min(nextChars.length, prefix + 1);
    }
    seqRef.current += 1;
    setDiff({ prefix, changeEnd, seq: seqRef.current });
  }, [value]);

  const chars = Array.from(value);
  const changedCount = Math.max(0, diff.changeEnd - diff.prefix);

  return (
    <span className={clsx('cn-val-pop cn-numeric', className)} style={style} aria-label={value}>
      {chars.map((ch, idx) => {
        const isChanged = diff.seq > 0 && idx >= diff.prefix && idx < diff.changeEnd;
        const distFromEnd = diff.changeEnd - 1 - idx;
        const stagger =
          isChanged && changedCount >= 2
            ? distFromEnd === 0
              ? '2'
              : distFromEnd === 1
                ? '1'
                : undefined
            : undefined;
        return (
          <span
            key={isChanged ? `${idx}-${diff.seq}` : `s-${idx}`}
            className={isChanged ? 'cn-val-pop__ch is-pop' : 'cn-val-pop__ch'}
            data-stagger={stagger}
            aria-hidden="true"
          >
            {ch === ' ' ? '\u00A0' : ch}
          </span>
        );
      })}
    </span>
  );
}

function SoftAnimatedValue({
  value,
  align,
  className,
  style,
}: {
  value: string;
  align: 'start' | 'center' | 'end';
  className?: string;
  style?: CSSProperties;
}) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const newRef = useRef<HTMLSpanElement>(null);
  const prevRef = useRef<string>(value);
  const timerRef = useRef<number | null>(null);
  const [swap, setSwap] = useState<{ oldText: string; newText: string; active: boolean } | null>(null);

  useLayoutEffect(() => {
    const prev = prevRef.current;
    if (prev === value) return;
    prevRef.current = value;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (isReducedMotion()) {
      setSwap(null);
      return;
    }
    const host = hostRef.current;
    if (host) {
      const w0 = host.getBoundingClientRect().width;
      if (w0 > 0) host.style.width = `${w0}px`;
    }
    setSwap({ oldText: prev, newText: value, active: false });
  }, [value]);

  useLayoutEffect(() => {
    if (!swap || swap.active) return;
    const host = hostRef.current;
    const nextEl = newRef.current;
    if (!host || !nextEl) return;
    const w1 = nextEl.getBoundingClientRect().width;
    void host.offsetWidth;
    if (w1 > 0) host.style.width = `${w1}px`;
    setSwap((cur) => (cur ? { ...cur, active: true } : null));
    timerRef.current = window.setTimeout(() => {
      if (hostRef.current) hostRef.current.style.width = '';
      setSwap(null);
      timerRef.current = null;
    }, 260);
  }, [swap]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const alignStyle: CSSProperties = {
    ...(align !== 'start' ? ({ '--cn-val-align': align } as CSSProperties) : null),
    ...style,
  };

  return (
    <span
      ref={hostRef}
      className={clsx('cn-val-soft cn-numeric', swap?.active && 'is-swapping', className)}
      style={alignStyle}
    >
      {swap ? (
        <>
          <span className="cn-val-soft__old" aria-hidden="true">
            {swap.oldText}
          </span>
          <span ref={newRef} className="cn-val-soft__new">
            {swap.newText}
          </span>
        </>
      ) : (
        value
      )}
    </span>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: LucideIcon;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="cn-empty">
      <span className="cn-empty__icon">
        <Icon icon={icon} size={48} />
      </span>
      <div className="cn-empty__title" {...zhHeadingProps(title)}>
        {renderChineseBreaks(title)}
      </div>
      {description && <div className="cn-empty__desc">{description}</div>}
      {action}
    </div>
  );
}

export function Kbd({ keys }: { keys: string }) {
  const parts = keys.split('+').filter(Boolean);
  return (
    <span className="cn-kbd-group">
      {parts.map((k, i) => (
        <span key={i} className="cn-kbd-slot">
          {i > 0 && <span className="cn-kbd-plus" aria-hidden="true">+</span>}
          <kbd className="cn-kbd">{keyLabel(k)}</kbd>
        </span>
      ))}
    </span>
  );
}

export function Skeleton() {
  return (
    <div className="cn-skeleton" aria-busy>
      <span />
      <span />
      <span />
    </div>
  );
}
