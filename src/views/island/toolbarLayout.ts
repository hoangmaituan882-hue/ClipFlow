import type { ToolbarApp } from '@/lib/types';

import type { IslandPanelId } from './islandData';
import type { RegionRect } from './regionSender';

export type ToolbarPanel = 'shelf' | 'screentime' | 'focus' | 'controls' | 'calendar' | 'weather' | 'system' | 'year' | 'units';
type Tool = 'start' | 'search' | 'capture' | 'clock' | 'wifi' | 'bluetooth' | ToolbarPanel;
export type ToolbarItem = { tool: Tool; width: number } | { tool: 'app'; width: number; app: ToolbarApp };
export type ToolbarGroup = RegionRect & { items: ToolbarItem[] };

export const toolbarClock = { w: 136, h: 30, r: 15 };
export const toolbarTop = 8;
const gap = 12;
const inset = 5;
const iconWidth = 29;

export function toolbarDate(now: number, language: string) {
  const date = new Date(now);
  if (/^(ja|zh)/i.test(language)) {
    const weekday = date.toLocaleDateString(language, { weekday: 'narrow' });
    return `${date.getDate()}日(${weekday})`;
  }
  return date.toLocaleDateString(language, { weekday: 'short', day: 'numeric' });
}

export function toolbarLayout(
  width: number,
  centerWidth: number,
  panels: IslandPanelId[],
  applications: ToolbarApp[],
  showWeather: boolean,
  centerIsClock: boolean,
  active: ToolbarPanel | null = null,
): ToolbarGroup[] {
  const groups: ToolbarGroup[] = [];
  const available = Math.floor((width - centerWidth) / 2) - gap * 2;
  const has = (panel: IslandPanelId) => panels.includes(panel);
  const item = (tool: Tool, size = iconWidth): ToolbarItem => ({ tool, width: size });
  const remaining = { left: available, right: available };
  const place = (side: 'left' | 'right', items: ToolbarItem[]) => {
    const size = inset * 2 + items.reduce((sum, entry) => sum + entry.width, 0);
    if (!items.length || size > remaining[side]) return;
    const offset = remaining[side] + gap;
    const x = side === 'left' ? offset - size : width - offset;
    groups.push({ x, y: toolbarTop, width: size, height: toolbarClock.h, items });
    remaining[side] -= size + gap;
  };

  const leftTools = ['system', 'focus', 'calendar', 'year'] as const;
  const keep = active && leftTools.find((tool) => tool === active && has(tool));
  const sizes = { system: [153, 74], focus: [102, 42], calendar: [82, 42], year: [88, 88] } as const;
  const reserve = keep ? sizes[keep][1] : 0;
  if (!centerIsClock && available >= 62 + (reserve ? reserve + gap : 0)) place('left', [item('clock', 52)]);
  const status = [];
  if (has('weather') && showWeather) status.push(item('weather', 52));
  if (has('controls')) {
    if (remaining.left < (status.length ? 110 : 58)) {
      status.length = 0;
      status.push(item('controls'));
    } else {
      status.push(item('wifi', 24), item('bluetooth', 24));
    }
  }
  if (!keep || remaining.left >= reserve + gap + inset * 2 + status.reduce((sum, entry) => sum + entry.width, 0)) {
    place('left', status);
  }
  let reservedLeft = reserve ? reserve + gap : 0;
  for (const tool of leftTools) {
    if (!has(tool)) continue;
    if (tool === keep) reservedLeft = 0;
    const [full, compact] = sizes[tool];
    const room = remaining.left - reservedLeft;
    if (room >= compact) place('left', [item(tool, (room >= full ? full : compact) - inset * 2)]);
  }

  const actions = [item('capture')];
  if (has('shelf')) actions.push(item('shelf'));
  if (has('controls') && !status.some((entry) => entry.tool === 'controls')) actions.unshift(item('controls'));
  const recent = has('screentime') && available >= 126;
  const budget = available - (recent ? 46 + gap : 0);
  const separate = budget >= 4 * inset + gap + iconWidth * (actions.length + 3);
  const splitControls = actions[0]?.tool === 'controls' && budget >= 440;
  const reserved = separate ? inset * 2 + gap + actions.length * iconWidth + (splitControls ? inset * 2 + gap : 0) : 0;
  const slots = Math.floor((budget - inset * 2 - reserved) / iconWidth);
  if (slots > 0) {
    const shell = slots >= 2 ? [item('start', 28), item('search')] : [item('start', 28)];
    const extras = separate ? [] : actions.slice(0, slots - shell.length);
    const count = slots - shell.length - extras.length;
    const apps = applications.slice(0, count).map((app): ToolbarItem => ({ tool: 'app', width: iconWidth, app }));
    place('right', [...shell, ...apps, ...extras]);
  }
  if (splitControls) place('right', actions.splice(0, 1));
  if (separate) place('right', actions);
  if (recent) place('right', [item('screentime', 36)]);
  place('right', [item('units', remaining.right >= 100 ? 90 : 34)]);
  return groups;
}

function itemCenter(group: ToolbarGroup, entry: ToolbarItem) {
  const preceding = group.items.slice(0, group.items.indexOf(entry));
  return group.x + inset + preceding.reduce((sum, item) => sum + item.width, 0) + entry.width / 2;
}

export function toolbarDropdown(group: ToolbarGroup, entry: ToolbarItem, width: number, panelWidth: number, panelHeight: number) {
  const size = Math.min(panelWidth, width - gap * 2);
  const anchor = itemCenter(group, entry);
  const x = Math.round(Math.max(gap, Math.min(width - gap - size, anchor - size / 2)));
  const y = group.y + group.height;
  return { x, y, width: size, height: panelHeight + gap, origin: (anchor - x) / size };
}

export function toolbarPopover(group: ToolbarGroup, entry: ToolbarItem, width: number, centerWidth: number, detail: boolean) {
  const right = group.x > width / 2;
  const room = Math.floor((width - centerWidth) / 2) - gap * 2;
  const preview = !['start', 'search', 'capture', 'app', 'clock'].includes(entry.tool);
  const size = Math.min(room, detail ? 282 : preview ? 224 : 174);
  const anchor = itemCenter(group, entry);
  const min = right ? width - room - gap : gap;
  return {
    x: Math.round(Math.max(min, Math.min(min + room - size, anchor - size / 2))),
    y: group.y + group.height + 7,
    width: size,
    height: detail && size >= 190 ? 108 : preview && size >= 150 ? 64 : 32,
  };
}
