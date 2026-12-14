import { describe, expect, it } from 'vitest';

import {
  createScreenRecordInvalidator,
  queryKeysForScreenRecordChange,
  queryKeysForSettingsWindowChange,
} from './useScreenTimeState';

describe('queryKeysForScreenRecordChange & cross-window sync (P2-01)', () => {
  it('limits immediate frame capture updates to lightweight frame keys and excludes sr-sidebar/sr-apps/sr-app-detail', () => {
    const keys = queryKeysForScreenRecordChange('frames').map((k) => k[0]);
    expect(keys).toEqual(['sr-day-frames', 'sr-favorites']);
    expect(keys).not.toContain('sr-sidebar');
    expect(keys).not.toContain('sr-apps');
    expect(keys).not.toContain('sr-app-detail');
    expect(keys).not.toContain('sr-storage-overview');
    expect(keys).not.toContain('sr-pulse-range');
    expect(keys).not.toContain('sr-month');
    expect(keys).not.toContain('sr-life-overview');
  });

  it('throttles heavy sr-apps/sr-app-detail under 1Hz bursts, fires trailing refresh after stop, and cleans up on unmount (Item 3 / R4)', () => {
    let clock = 1_000_000;
    let nextTimerId = 1;
    const scheduled = new Map<number, { due: number; fn: () => void }>();
    const advanceTo = (targetMs: number) => {
      clock = targetMs;
      for (const [id, entry] of Array.from(scheduled.entries())) {
        if (entry.due <= clock) {
          scheduled.delete(id);
          entry.fn();
        }
      }
    };

    const counts: Record<string, number> = {};
    const { dispatch, dispose } = createScreenRecordInvalidator(
      (key) => {
        const head = key[0];
        if (!head) return;
        counts[head] = (counts[head] ?? 0) + 1;
      },
      15_000,
      {
        now: () => clock,
        setTimeout: (fn, ms) => {
          const id = nextTimerId++;
          scheduled.set(id, { due: clock + ms, fn });
          return id as unknown as ReturnType<typeof globalThis.setTimeout>;
        },
        clearTimeout: (id) => {
          scheduled.delete(id as unknown as number);
        },
      },
    );

    // 1. 模拟 1 秒抓帧连续触发 20 秒（t=0..19s）
    for (let sec = 0; sec < 20; sec += 1) {
      advanceTo(1_000_000 + sec * 1_000);
      dispatch('frames', clock);
    }
    expect(counts['sr-day-frames']).toBe(20);
    expect(counts['sr-favorites']).toBe(20);
    expect(counts['sr-sidebar'] ?? 0).toBe(0);
    // 20s 突发期间仅在 t=0s 与 t=15s 触发 2 次重聚合
    expect(counts['sr-apps']).toBe(2);
    expect(counts['sr-app-detail']).toBe(2);

    // 2. 停止抓帧后推进至 t=30s（15s 窗口结束），尾部定时器必须补刷一次最终聚合
    advanceTo(1_000_000 + 30_000);
    expect(counts['sr-apps']).toBe(3);
    expect(counts['sr-app-detail']).toBe(3);

    // 3. 仅有第 0s、1s 两次事件时，第 15s 必须补刷；若提前 dispose 则不再触发
    const c2: Record<string, number> = {};
    clock = 2_000_000;
    const inv2 = createScreenRecordInvalidator(
      (key) => {
        const head = key[0];
        if (!head) return;
        c2[head] = (c2[head] ?? 0) + 1;
      },
      15_000,
      {
        now: () => clock,
        setTimeout: (fn, ms) => {
          const id = nextTimerId++;
          scheduled.set(id, { due: clock + ms, fn });
          return id as unknown as ReturnType<typeof globalThis.setTimeout>;
        },
        clearTimeout: (id) => {
          scheduled.delete(id as unknown as number);
        },
      },
    );
    inv2.dispatch('frames', 2_000_000);
    inv2.dispatch('frames', 2_001_000);
    expect(c2['sr-apps']).toBe(1);
    advanceTo(2_015_000);
    expect(c2['sr-apps']).toBe(2);

    // rules 仅刷新 sr-apps，不得提前取消仍在等待的 sr-app-detail 尾部补刷（R4）
    inv2.dispatch('frames', 2_015_500);
    inv2.dispatch('rules', 2_016_000);
    advanceTo(2_030_500);
    expect(c2['sr-app-detail']).toBe(3);

    // 卸载清理：产生新帧后立即 dispose，推进时间不再触发
    inv2.dispatch('frames', 2_031_000);
    inv2.dispose();
    advanceTo(2_060_000);
    expect(c2['sr-apps']).toBe(4);
    expect(c2['sr-app-detail']).toBe(3);
    dispose();
  });

  it('refreshes sr-day-gaps on sessions and sr-apps/sr-app-detail/sr-dynamics-day on storage', () => {
    const sessKeys = queryKeysForScreenRecordChange('sessions').map((k) => k[0]);
    expect(sessKeys).toContain('sr-day-gaps');
    expect(sessKeys).toContain('sr-day');

    const storageKeys = queryKeysForScreenRecordChange('storage').map((k) => k[0]);
    expect(storageKeys).toContain('sr-storage-overview');
    expect(storageKeys).toContain('sr-apps');
    expect(storageKeys).toContain('sr-app-detail');
    expect(storageKeys).toContain('sr-dynamics-day');
    expect(storageKeys).not.toContain('sr-pulse-range');
  });

  it('scopes pulse, life, events, and settings updates independently', () => {
    expect(queryKeysForScreenRecordChange('pulse').map((k) => k[0])).toEqual([
      'sr-pulse-range',
      'sr-pulse-config',
      'sr-pulse-categories',
    ]);
    expect(queryKeysForScreenRecordChange('life').map((k) => k[0])).toEqual(['sr-life-overview']);
    expect(queryKeysForScreenRecordChange('events').map((k) => k[0])).toEqual([
      'sr-events',
      'sr-day',
      'sr-dynamics-day',
    ]);
    expect(queryKeysForScreenRecordChange('settings').map((k) => k[0])).toEqual([
      'sr-sidebar',
      'sr-live',
      'sr-pulse-config',
    ]);
  });

  it('syncs sr-pulse-config in independent settings window when main window emits pulse/settings change', () => {
    // 防止主窗修改 Pulse 采集开关后独立设置窗持有陈旧缓存导致下次提交回退配置
    expect(queryKeysForSettingsWindowChange('pulse').map((k) => k[0])).toEqual(['sr-pulse-config']);
    expect(queryKeysForSettingsWindowChange('settings').map((k) => k[0])).toContain('sr-pulse-config');
    // 1 秒抓帧不触发设置窗侧栏（避免全库 SUM(bytes)）
    expect(queryKeysForSettingsWindowChange('frames').map((k) => k[0])).toEqual(['sr-settings-live']);
    expect(queryKeysForSettingsWindowChange('life')).toEqual([]);
    expect(queryKeysForSettingsWindowChange(null).map((k) => k[0])).toContain('sr-pulse-config');
  });

  it('falls back to full invalidation when scope is null or omitted', () => {
    expect(queryKeysForScreenRecordChange(null).length).toBeGreaterThanOrEqual(17);
    expect(queryKeysForScreenRecordChange(undefined).length).toBeGreaterThanOrEqual(17);
  });
});
