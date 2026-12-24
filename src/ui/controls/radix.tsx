// Radix UI 交互控件（Switch / Select / Slider），独立拆分以避免轻量浮窗拖拽 Radix 依赖。

import * as RadixSelect from '@radix-ui/react-select';
import * as RadixSlider from '@radix-ui/react-slider';
import * as RadixSwitch from '@radix-ui/react-switch';
import clsx from 'clsx';
import { Check, ChevronsUpDown } from 'lucide-react';
import type { CSSProperties, MouseEventHandler } from 'react';

export function Switch({
  checked,
  onChange,
  disabled,
  label,
  size = 'md',
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  label?: string;
  size?: 'sm' | 'md';
}) {
  return (
    <RadixSwitch.Root
      className={clsx('cn-switch', size === 'sm' && 'cn-switch--sm')}
      checked={checked}
      onCheckedChange={onChange}
      disabled={disabled}
      aria-label={label}
    >
      <RadixSwitch.Thumb className="cn-switch__thumb" />
    </RadixSwitch.Root>
  );
}

const SELECT_EMPTY_SENTINEL = '__cn_select_empty__';

export function Select<T extends string>({
  value,
  options,
  onChange,
  width,
  disabled,
  size = 'md',
  className,
  style,
  ariaLabel,
  placeholder,
  title,
  onTriggerClick,
  onTriggerContextMenu,
}: {
  value: T;
  options: { value: T; label: string; disabled?: boolean }[];
  onChange: (v: T) => void;
  width?: number | string;
  disabled?: boolean;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  className?: string;
  style?: CSSProperties;
  ariaLabel?: string;
  placeholder?: string;
  title?: string;
  onTriggerClick?: MouseEventHandler<HTMLButtonElement>;
  onTriggerContextMenu?: MouseEventHandler<HTMLButtonElement>;
}) {
  const encode = (v: string) => (v === '' ? SELECT_EMPTY_SENTINEL : v);
  const decode = (v: string) => (v === SELECT_EMPTY_SENTINEL ? '' : v);
  const triggerStyle: CSSProperties | undefined =
    width !== undefined || style
      ? {
          ...(width !== undefined ? { minWidth: width } : null),
          ...style,
        }
      : undefined;

  return (
    <RadixSelect.Root value={encode(value)} disabled={disabled} onValueChange={(v) => onChange(decode(v) as T)}>
      <RadixSelect.Trigger
        className={clsx('cn-select-trigger', size !== 'md' && `cn-select-trigger--${size}`, className)}
        style={triggerStyle}
        aria-label={ariaLabel}
        title={title}
        onClick={onTriggerClick}
        onContextMenu={onTriggerContextMenu}
      >
        <RadixSelect.Value placeholder={placeholder} />
        <RadixSelect.Icon className="cn-select-icon">
          <ChevronsUpDown size={size === 'xs' ? 11 : 12} strokeWidth={1.5} />
        </RadixSelect.Icon>
      </RadixSelect.Trigger>
      <RadixSelect.Portal>
        <RadixSelect.Content className="cn-menu cn-select-content" position="popper" sideOffset={4} collisionPadding={8}>
          <RadixSelect.Viewport className="cn-menu__content cn-select-viewport">
            {options.map((o) => (
              <RadixSelect.Item
                key={encode(o.value)}
                value={encode(o.value)}
                disabled={o.disabled}
                className="cn-menu__item"
              >
                <span className="cn-menu__check">
                  <RadixSelect.ItemIndicator>
                    <Check size={12} strokeWidth={2} />
                  </RadixSelect.ItemIndicator>
                </span>
                <RadixSelect.ItemText>{o.label}</RadixSelect.ItemText>
              </RadixSelect.Item>
            ))}
          </RadixSelect.Viewport>
        </RadixSelect.Content>
      </RadixSelect.Portal>
    </RadixSelect.Root>
  );
}

export function Slider({
  value,
  min,
  max,
  step = 1,
  defaultValue,
  onChange,
  onCommit,
  width,
  label,
  className,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultValue?: number;
  onChange: (v: number) => void;
  onCommit?: (v: number) => void;
  width?: number;
  label?: string;
  className?: string;
}) {
  const defaultPct =
    defaultValue !== undefined && max > min
      ? Math.max(0, Math.min(100, ((defaultValue - min) / (max - min)) * 100))
      : null;

  return (
    <RadixSlider.Root
      className={clsx('cn-slider', className)}
      style={width ? { width } : undefined}
      value={[value]}
      min={min}
      max={max}
      step={step}
      onValueChange={(v) => onChange(v[0] ?? value)}
      onValueCommit={(v) => onCommit?.(v[0] ?? value)}
    >
      <RadixSlider.Track className="cn-slider__track">
        <RadixSlider.Range className="cn-slider__range" />
        {defaultPct !== null && (
          <span
            aria-hidden="true"
            className="cn-slider__default"
            style={{ left: `${defaultPct}%` }}
          />
        )}
      </RadixSlider.Track>
      <RadixSlider.Thumb className="cn-slider__thumb" aria-label={label} />
    </RadixSlider.Root>
  );
}
