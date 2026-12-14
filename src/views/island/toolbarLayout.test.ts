import { afterEach, describe, expect, it, vi } from 'vitest';

import type { IslandPanelId } from './islandData';
import { createRegionSender, islandPillBox } from './regionSender';
import { toolbarClock, toolbarDate, toolbarDropdown, toolbarLayout, toolbarPopover } from './toolbarLayout';
import { defaultConversion, unitResult } from './UnitPanel';

const panels: IslandPanelId[] = ['shelf', 'focus', 'controls', 'calendar', 'screentime', 'weather', 'system', 'year'];
const apps = Array.from({ length: 5 }, (_, handle) => ({ handle, name: String(handle), icon: null, active: !handle }));

describe('顶部工具栏', () => {
  it('在不同缩放、歌词、圆泡和展开宽度下始终留出中央区域与组间空隙', () => {
    for (const width of [640, 800, 853, 920, 1024, 1093, 1280, 1366, 1536, 1920, 2560]) {
      for (const center of [136, 228, 316, 440, 660, 820]) {
        const groups = toolbarLayout(width, center, panels, apps, true, center === toolbarClock.w).sort((left, right) => left.x - right.x);
        let last = 0;
        const clear = (box: { x: number; width: number }) => {
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(width);
          expect(box.x + box.width <= (width - center) / 2 - 12 || box.x >= (width + center) / 2 + 12).toBe(true);
        };
        for (const group of groups) {
          expect(group.x - last).toBeGreaterThanOrEqual(12);
          last = group.x + group.width;
          clear(group);
          for (const entry of group.items) {
            clear(toolbarPopover(group, entry, width, center, entry.tool === 'screentime'));
            const drop = toolbarDropdown(group, entry, width, 660, 438);
            expect(drop.x).toBeGreaterThanOrEqual(12);
            expect(drop.x + drop.width).toBeLessThanOrEqual(width - 12);
            expect(drop.y).toBe(group.y + group.height);
            expect(drop.y + drop.height).toBeLessThan(560);
            expect(drop.origin).toBeGreaterThan(0);
            expect(drop.origin).toBeLessThan(1);
          }
        }
      }
    }
  });

  it('150% 缩放下以时钟为中心向外排列，左右宽度独立', () => {
    const full = toolbarLayout(3840 / 1.5, toolbarClock.w, panels, apps, true, true);
    expect(full.map(({ x, width, y, height }) => [x, width, y, height])).toEqual([
      [1090, 110, 8, 30], [925, 153, 8, 30], [811, 102, 8, 30], [717, 82, 8, 30],
      [617, 88, 8, 30], [1360, 212, 8, 30], [1584, 39, 8, 30], [1635, 68, 8, 30],
      [1715, 46, 8, 30], [1773, 100, 8, 30],
    ]);
    expect(full.map((group) => group.items.map((entry) => entry.tool))).toEqual([
      ['weather', 'wifi', 'bluetooth'], ['system'], ['focus'], ['calendar'], ['year'],
      ['start', 'search', 'app', 'app', 'app', 'app', 'app'], ['controls'], ['capture', 'shelf'],
      ['screentime'], ['units'],
    ]);
    expect(toolbarDate(new Date(2026, 11, 13).getTime(), 'ja-JP')).toBe('13日(日)');
  });

  it('没有应用列表也不移动中心锚点，关闭组件不留空组，实时活动期间才补时钟', () => {
    const hidden = toolbarLayout(1920, 136, panels, [], false, true);
    expect(hidden.flatMap((group) => group.items.map((entry) => entry.tool))).toEqual([
      'wifi', 'bluetooth', 'system', 'focus', 'calendar', 'year', 'start', 'search', 'controls', 'capture', 'shelf', 'screentime', 'units',
    ]);
    expect(hidden.find((group) => group.items[0]?.tool === 'start')?.x).toBe(1040);
    const minimal = toolbarLayout(1920, 228, [], [], false, false);
    expect(minimal.flatMap((group) => group.items.map((entry) => entry.tool))).toEqual([
      'clock', 'start', 'search', 'capture', 'units',
    ]);
    expect(toolbarLayout(640, 660, panels, apps, true, false)).toEqual([]);
    expect(toolbarLayout(640, 500, panels, apps, true, false).map((group) => group.items[0]?.tool))
      .toEqual(['controls', 'start']);
  });

  it('计时开始后中央岛加宽，仍为已打开的计时面板保留锚点', () => {
    for (const center of [136, 228, 316]) {
      const groups = toolbarLayout(880, center, panels, apps, true, center === 136, 'focus');
      expect(groups.some((group) => group.items.some((entry) => entry.tool === 'focus'))).toBe(true);
    }
  });
});

describe('单位胶囊', () => {
  it('按真实比例换算，处理温标偏移与空输入', () => {
    expect(unitResult(defaultConversion)).toBe('0.621371');
    expect(unitResult({ category: 'temperature', input: '32', from: '°F', to: '°C' })).toBe('0');
    expect(unitResult({ category: 'temperature', input: '-40', from: '°C', to: '°F' })).toBe('-40');
    expect(unitResult({ category: 'mass', input: '1', from: 'lb', to: 'kg' })).toBe('0.453592');
    expect(unitResult({ category: 'time', input: '1,5', from: 'h', to: 'min' })).toBe('90');
    for (const input of ['', ' ', 'Infinity', 'abc']) expect(unitResult({ ...defaultConversion, input })).toBe('—');
  });
});

describe('顶栏与中央岛独立裁剪', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('侧栏即关即穿透，中央收起保留动画，改变画布宽度后清除旧坐标', () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { innerHeight: 560, setTimeout, clearTimeout });
    const send = vi.fn();
    const update = createRegionSender(send);
    const open = islandPillBox(1920, 440, 244, 30, 40);
    const closed = islandPillBox(1920, 228, 34, 12, 12);
    const side = { x: 14, y: 10, width: 74, height: 34 };
    update([open], [side], 1920);
    update([closed], [], 1920);
    expect(send).toHaveBeenLastCalledWith([closed, open], [], 1920);
    const original = islandPillBox(920, 228, 34, 12, 12);
    update([original], [], 920);
    vi.advanceTimersByTime(800);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenLastCalledWith([original], [], 920);
  });
});
