import { createInstance } from 'i18next';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it } from 'vitest';

import enUS from '@/i18n/en-US';
import jaJP from '@/i18n/ja-JP';
import zhCN from '@/i18n/zh-CN';
import type { IslandSystemSnapshot } from '@/lib/types';

import { SystemCard, SystemPanel } from './IslandSystemPanel';
import { appendCpuSample, cpuTrace, nearestCpuPoint, type CpuSample } from './systemMonitor';

const idle = { cpuPct: 0, netDownBps: 0, netUpBps: 0 };

describe('island system monitor', () => {
  it('skips the initial baseline, but retains subsequent idle readings', () => {
    const baseline = appendCpuSample(null, idle, 0);
    expect(baseline).toEqual([]);
    expect(appendCpuSample(baseline, idle, 1000)).toEqual([{ at: 1000, value: 0 }]);
    expect(appendCpuSample(null, { ...idle, netUpBps: 1 }, 0)).toEqual([{ at: 0, value: 0 }]);
  });

  it('bounds the meter and rejects invalid points', () => {
    expect(appendCpuSample(null, { ...idle, cpuPct: 110 }, 0)[0]?.value).toBe(100);
    expect(appendCpuSample([], { ...idle, cpuPct: -2 }, 0)[0]?.value).toBe(0);
    expect(appendCpuSample([], { ...idle, cpuPct: NaN }, 0)).toEqual([]);
    expect(appendCpuSample([], idle, Infinity)).toEqual([]);
  });

  it('starts a new trace across gaps and backwards clock changes', () => {
    const history = [{ at: 2000, value: 10 }];
    expect(appendCpuSample(history, idle, 5000)).toHaveLength(2);
    for (const at of [5001, 2000, 1000]) {
      expect(appendCpuSample(history, idle, at)).toEqual([{ at, value: 0 }]);
    }
  });

  it('limits the trace to 30 seconds and 60 samples', () => {
    let history: CpuSample[] = [];
    for (let at = 0; at <= 45_000; at += 1000) history = appendCpuSample(history, idle, at);
    expect(history[0]?.at).toBe(15_000);
    expect(history).toHaveLength(31);
    for (let at = 45_100; at <= 53_000; at += 100) history = appendCpuSample(history, idle, at);
    expect(history).toHaveLength(60);
    expect(history.at(-1)?.at).toBe(53_000);
  });

  it('plots actual elapsed time and selects the closest sample', () => {
    const trace = cpuTrace([{ at: 0, value: 100 }, { at: 500, value: 75 }, { at: 2000, value: 0 }]);
    expect(trace.map(({ x, y }) => [x, y])).toEqual([[0, 0], [25, 25], [100, 100]]);
    expect(nearestCpuPoint(trace, 60)?.at).toBe(500);
    expect(nearestCpuPoint(trace, 65)?.at).toBe(2000);
    expect(nearestCpuPoint(trace, -10)?.value).toBe(100);
    expect(nearestCpuPoint(cpuTrace([]), 10)).toBeUndefined();
    expect(cpuTrace([{ at: 100, value: 23 }])[0]).toMatchObject({ x: 100, y: 77 });
  });

  it.each([zhCN, enUS, jaJP])('renders live and unavailable readings in $island.system', async (translation) => {
    const i18n = createInstance();
    await i18n.init({ lng: 'test', resources: { test: { translation } } });
    const noop = () => undefined;
    const desktop: IslandSystemSnapshot = {
      ...idle, memUsedMb: 8192, memTotalMb: 16384, memPct: 50,
      charging: false, hasBattery: false, batteryPct: null, uptimeSecs: 3600,
      volume: 0.53, muted: true, micMuted: null, keepAwake: false,
    };
    const render = (snap: IslandSystemSnapshot | null, cpuHistory: CpuSample[]) =>
      renderToStaticMarkup(createElement(I18nextProvider, { i18n },
        createElement(SystemPanel, {
          snap, cpuHistory, micMuted: snap?.micMuted ?? null, keepAwake: snap?.keepAwake ?? false,
          onSetVolume: noop, onToggleMic: noop, onToggleAwake: noop, onInteractingChange: noop,
        }),
        createElement(SystemCard, { snap, cpuHistory, onOpen: noop }),
      ));

    const empty = render(null, []);
    expect(empty).not.toContain('0 B/s');
    expect(empty).not.toContain('isl-monitor__marker');
    const plots = empty.match(/class="isl-monitor__plot".*?<\/svg>/g);
    expect(plots).toHaveLength(2);
    expect(plots?.join('')).not.toContain('<polyline');
    expect(empty).toContain(translation.island.micUnavailable);
    const ready = render(desktop, [{ at: 0, value: 0 }]);
    expect(ready).toContain('0 B/s');
    expect(ready).toContain('8.0 / 16 GB');
    expect(ready).toContain('1h');
    expect(ready).not.toContain(translation.island.onBattery);
    expect(ready).toContain(`aria-valuetext="${translation.island.muted}"`);
    expect(ready).toContain('value="53"');
    const laptop = render(
      { ...desktop, hasBattery: true, batteryPct: 87, charging: true, micMuted: false, netDownBps: 2048 },
      [{ at: 0, value: 10 }, { at: 1000, value: 31 }],
    );
    expect(laptop).toContain('2.0 KB/s');
    expect(laptop).toContain('87%');
    expect(laptop).toContain(translation.island.acPower);
    expect(laptop).not.toContain(translation.island.micUnavailable);
    expect(laptop.match(/<polyline points="0,90 100,69"/g)).toHaveLength(2);
  });
});
