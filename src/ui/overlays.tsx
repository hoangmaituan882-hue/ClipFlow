// 浮层类组件：右键菜单 / 下拉菜单，以及对轻量化 Tooltip / Dialog / Toast 宿主的兼容再导出。

import * as RadixContext from '@radix-ui/react-context-menu';
import * as RadixDropdown from '@radix-ui/react-dropdown-menu';
import clsx from 'clsx';
import { Check, type LucideIcon } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { shortcutLabel } from '@/lib/platform';

import { Icon } from './controls';

export { confirmDialog, DialogHost, notify, promptDialog, Toaster, Tooltip, TooltipProvider } from './host';

// ───────────────────────── 菜单 ─────────────────────────

export interface MenuItemSpec {
  label?: string;
  icon?: LucideIcon;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  /** 单选列表（筛选这种）：照样显示图标，选中的那项文字变强调色、末尾一个勾 */
  selected?: boolean;
  onSelect?: () => void;
  separator?: boolean;
  submenu?: MenuItemSpec[];
}

type Primitive = typeof RadixContext | typeof RadixDropdown;

function renderItems(P: Primitive, items: MenuItemSpec[]): ReactNode {
  return items.map((item, i) => {
    if (item.separator) return <P.Separator key={i} className="cn-menu__sep" />;
    if (item.submenu) {
      return (
        <P.Sub key={i}>
          <P.SubTrigger className="cn-menu__item">
            {item.icon && <Icon icon={item.icon} size={14} />}
            {item.label}
            <span className="cn-menu__shortcut">›</span>
          </P.SubTrigger>
          <P.Portal>
            <P.SubContent className="cn-menu cn-menu--submenu" sideOffset={4}>
              <div className="cn-menu__content">{renderItems(P, item.submenu)}</div>
            </P.SubContent>
          </P.Portal>
        </P.Sub>
      );
    }
    return (
      <P.Item
        key={i}
        className={clsx('cn-menu__item', item.danger && 'cn-menu__item--danger', item.selected && 'cn-menu__item--selected')}
        disabled={item.disabled}
        onSelect={item.onSelect}
      >
        {item.selected !== undefined ? (
          <>
            {item.icon && <Icon icon={item.icon} size={14} />}
            <span className="cn-menu__text">{item.label}</span>
            {item.selected && <Icon icon={Check} size={14} className="cn-menu__tick" />}
          </>
        ) : item.checked !== undefined ? (
          <span className="cn-menu__check">{item.checked ? '✓' : ''}</span>
        ) : (
          item.icon && <Icon icon={item.icon} size={14} />
        )}
        {item.selected === undefined && item.label}
        {item.shortcut && <span className="cn-menu__shortcut">{shortcutLabel(item.shortcut)}</span>}
      </P.Item>
    );
  });
}

export function ContextMenu({
  items,
  children,
  onOpenChange,
  onClosed,
}: {
  items: MenuItemSpec[];
  children: ReactNode;
  onOpenChange?: (open: boolean) => void;
  /** 菜单收起后焦点交给调用方放（默认还给触发的元素） */
  onClosed?: () => void;
}) {
  return (
    <RadixContext.Root onOpenChange={onOpenChange}>
      <RadixContext.Trigger asChild>{children}</RadixContext.Trigger>
      <RadixContext.Portal>
        <RadixContext.Content
          className="cn-menu"
          collisionPadding={8}
          onCloseAutoFocus={
            onClosed
              ? (e) => {
                  e.preventDefault();
                  onClosed();
                }
              : undefined
          }
        >
          <div className="cn-menu__content">{renderItems(RadixContext, items)}</div>
        </RadixContext.Content>
      </RadixContext.Portal>
    </RadixContext.Root>
  );
}

export function FloatingContextMenu({
  open,
  position,
  items,
  onOpenChange,
  onClosed,
  className,
}: {
  open: boolean;
  position: { x: number; y: number } | null;
  items: MenuItemSpec[];
  onOpenChange: (open: boolean) => void;
  /** 菜单收起后焦点交给调用方放（默认阻止焦点跳回 1×1 隐藏锚点） */
  onClosed?: () => void;
  className?: string;
}) {
  const [cached, setCached] = useState<{ pos: { x: number; y: number }; items: MenuItemSpec[] }>({
    pos: { x: 0, y: 0 },
    items: [],
  });
  const onOpenChangeRef = useRef(onOpenChange);
  const clearClickSuppressRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    onOpenChangeRef.current = onOpenChange;
  }, [onOpenChange]);

  useLayoutEffect(() => {
    if (!open) return;
    setCached((prev) => {
      const nextPos = position ?? prev.pos;
      const nextItems = items.length > 0 ? items : prev.items;
      if (prev.pos === nextPos && prev.items === nextItems) return prev;
      return { pos: nextPos, items: nextItems };
    });
  }, [open, position, items]);

  // 打开期间监听任意容器滚动（捕获阶段），滚动页面时立刻收起菜单避免漂移
  useEffect(() => {
    if (!open) return;
    const onScroll = (e: Event) => {
      if (e.target instanceof Element && e.target.closest('.cn-menu')) return;
      onOpenChangeRef.current(false);
    };
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => window.removeEventListener('scroll', onScroll, { capture: true });
  }, [open]);

  useEffect(() => {
    return () => {
      clearClickSuppressRef.current?.();
      clearClickSuppressRef.current = null;
    };
  }, []);

  const activePos = open && position ? position : cached.pos;
  const activeItems = open ? items : cached.items;

  const anchor = (
    <RadixDropdown.Trigger
      type="button"
      aria-hidden="true"
      tabIndex={-1}
      style={{
        position: 'fixed',
        left: activePos.x,
        top: activePos.y,
        width: 1,
        height: 1,
        minWidth: 0,
        minHeight: 0,
        padding: 0,
        margin: 0,
        border: 0,
        background: 'transparent',
        overflow: 'hidden',
        opacity: 0,
        pointerEvents: 'none',
      }}
    />
  );

  return (
    <RadixDropdown.Root open={open && activeItems.length > 0} onOpenChange={onOpenChange} modal={false}>
      {typeof document !== 'undefined' ? createPortal(anchor, document.body) : anchor}
      <RadixDropdown.Portal>
        <RadixDropdown.Content
          key={`${activePos.x},${activePos.y}`}
          className={clsx('cn-menu', className)}
          align="start"
          side="bottom"
          sideOffset={0}
          collisionPadding={8}
          onPointerDownOutside={(e) => {
            // 左键点击菜单外收起时吞掉紧随其后的 click，防止点击穿透到底层卡片/记录；
            // 右键（button === 2）放行，允许直接右键另一张卡片无缝切换菜单目标。
            if (e.detail.originalEvent.button === 0) {
              clearClickSuppressRef.current?.();
              const suppress = (ev: MouseEvent) => {
                ev.preventDefault();
                ev.stopPropagation();
                cleanup();
              };
              const timer = window.setTimeout(() => cleanup(), 300);
              const cleanup = () => {
                window.clearTimeout(timer);
                window.removeEventListener('click', suppress, true);
                if (clearClickSuppressRef.current === cleanup) {
                  clearClickSuppressRef.current = null;
                }
              };
              clearClickSuppressRef.current = cleanup;
              window.addEventListener('click', suppress, true);
            }
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            onClosed?.();
          }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="cn-menu__content">{renderItems(RadixDropdown, activeItems)}</div>
        </RadixDropdown.Content>
      </RadixDropdown.Portal>
    </RadixDropdown.Root>
  );
}

export function DropdownMenu({
  items,
  children,
  align = 'end',
  className,
  onCloseAutoFocus,
}: {
  items: MenuItemSpec[];
  children: ReactNode;
  align?: 'start' | 'center' | 'end';
  className?: string;
  /** 收起后焦点放哪（默认还给触发的按钮）；调 preventDefault() 自己放 */
  onCloseAutoFocus?: (e: Event) => void;
}) {
  return (
    <RadixDropdown.Root>
      <RadixDropdown.Trigger asChild>{children}</RadixDropdown.Trigger>
      <RadixDropdown.Portal>
        <RadixDropdown.Content className={clsx('cn-menu', className)} align={align} sideOffset={4} collisionPadding={8} onCloseAutoFocus={onCloseAutoFocus}>
          <div className="cn-menu__content">{renderItems(RadixDropdown, items)}</div>
        </RadixDropdown.Content>
      </RadixDropdown.Portal>
    </RadixDropdown.Root>
  );
}
