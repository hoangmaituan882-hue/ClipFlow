// 「小工具」聚合页声明式快捷工具注册表与路由解析。

import {
  Calendar,
  Camera,
  Download,
  Gauge,
  Languages,
  type LucideIcon,
  Pin,
  Sparkles,
} from 'lucide-react';

import type { ToolLaunchActionId } from '@/lib/types/focus';

export interface ToolRegistryItem {
  id: string;
  action: ToolLaunchActionId;
  icon: LucideIcon;
  tint: string;
  labelKey: string;
  hotkeyField?: 'pinClipboard' | 'inputTranslate' | 'ai';
  overflowActions?: { action: ToolLaunchActionId; labelKey: string }[];
}

export const QUICK_TOOLS: readonly ToolRegistryItem[] = [
  {
    id: 'capture-delayed',
    action: 'capture-delayed',
    icon: Camera,
    tint: 'var(--cn-accent)',
    labelKey: 'tools.hub.actionCaptureDelayed',
  },
  {
    id: 'pin-clipboard',
    action: 'pin-clipboard',
    icon: Pin,
    tint: 'var(--cn-purple)',
    labelKey: 'tools.hub.actionPinClipboard',
    hotkeyField: 'pinClipboard',
    overflowActions: [
      { action: 'pin-restore', labelKey: 'tools.hub.actionPinRestore' },
      { action: 'pin-release-through', labelKey: 'tools.hub.actionPinReleaseThrough' },
    ],
  },
  {
    id: 'input-translate',
    action: 'input-translate',
    icon: Languages,
    tint: 'var(--cn-mint)',
    labelKey: 'tools.hub.actionInputTranslate',
    hotkeyField: 'inputTranslate',
  },
  {
    id: 'ai',
    action: 'ai',
    icon: Sparkles,
    tint: 'var(--cn-indigo)',
    labelKey: 'tools.hub.actionAi',
    hotkeyField: 'ai',
  },
];

export const PLUGIN_ICONS: Record<string, LucideIcon> = {
  calendar: Calendar,
  gauge: Gauge,
  download: Download,
};

export function parseToolsRoute(section: string | null | undefined): {
  view: 'hub' | 'focus';
  reviewSessionId: string | null;
} {
  if (!section) return { view: 'hub', reviewSessionId: null };
  if (section === 'focus') return { view: 'focus', reviewSessionId: null };
  if (section.startsWith('focus-review:')) {
    const sid = section.slice('focus-review:'.length).trim();
    return { view: 'focus', reviewSessionId: sid || null };
  }
  return { view: 'hub', reviewSessionId: null };
}
