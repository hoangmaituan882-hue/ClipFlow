// 浮层类组件：右键菜单 / 下拉菜单，以及对轻量化 Tooltip / Dialog / Toast 宿主的兼容再导出。

import * as RadixContext from '@radix-ui/react-context-menu';
import * as RadixDropdown from '@radix-ui/react-dropdown-menu';
import clsx from 'clsx';
import { Check, type LucideIcon } from 'lucide-react';
import { useRef, type ReactNode } from 'react';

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
  const lastPosRef = useRef({ x: 0, y: 0 });
  const lastItemsRef = useRef<MenuItemSpec[]>([]);
  if (open && position) {
    lastPosRef.current = position;
  }
  if (open && items.length > 0) {
    lastItemsRef.current = items;
  }
  const activePos = open && position ? position : lastPosRef.current;
  const activeItems = open ? items : lastItemsRef.current;

  return (
    <RadixDropdown.Root open={open && activeItems.length > 0} onOpenChange={onOpenChange} modal={false}>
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
      <RadixDropdown.Portal>
        <RadixDropdown.Content
          key={`${activePos.x},${activePos.y}`}
          className={clsx('cn-menu', className)}
          align="start"
          side="bottom"
          sideOffset={0}
          collisionPadding={8}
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
