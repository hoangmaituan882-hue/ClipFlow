import { describe, expect, it, vi } from 'vitest';

import { mergeSettingsThreeWay } from './settings';
import type { Settings } from './types';

describe('mergeSettingsThreeWay', () => {
  it('preserves server-side revoked cloud consent while keeping local unrelated edits', () => {
    const base = {
      screenRecord: {
        allowCloudOcr: true,
        ocrUpgradeMode: 'background_slow',
        captureIntervalSecs: 3,
        captureDir: '',
      },
    };
    const server = {
      screenRecord: {
        allowCloudOcr: false,
        ocrUpgradeMode: 'local_only',
        captureIntervalSecs: 3,
        captureDir: 'E:/NewFrames',
      },
    };
    const local = {
      screenRecord: {
        allowCloudOcr: true,
        ocrUpgradeMode: 'background_slow',
        captureIntervalSecs: 5,
        captureDir: '',
      },
    };

    const merged = mergeSettingsThreeWay(server, base, local);
    expect(merged.screenRecord.allowCloudOcr).toBe(false);
    expect(merged.screenRecord.ocrUpgradeMode).toBe('local_only');
    expect(merged.screenRecord.captureDir).toBe('E:/NewFrames');
    expect(merged.screenRecord.captureIntervalSecs).toBe(5);
  });
});

describe('useSettingsStore.load version guard', () => {
  it('does not overwrite fresher settings-changed updates received while load() is in flight', async () => {
    vi.resetModules();
    const listeners: { onChanged?: (s: Settings) => void } = {};
    let resolveLoad!: (s: Settings) => void;

    vi.doMock('./events', () => ({
      on: vi.fn(async (_event: string, handler: (payload: Settings) => void) => {
        listeners.onChanged = handler;
        return () => undefined;
      }),
    }));
    vi.doMock('./ipc/system', () => ({
      system: {
        settings: vi.fn(
          () =>
            new Promise<Settings>((resolve) => {
              resolveLoad = resolve;
            }),
        ),
        setSettings: vi.fn(),
      },
    }));

    const { initSettingsSync, useSettingsStore } = await import('./settings');
    initSettingsSync();
    const loading = useSettingsStore.getState().load();

    // 在 load() 返回旧语言 zh-CN 之前，跨窗口广播已推送新语言 en-US
    const newer = { general: { language: 'en-US' } } as Settings;
    const stale = { general: { language: 'zh-CN' } } as Settings;
    expect(listeners.onChanged).toBeDefined();
    listeners.onChanged?.(newer);
    expect(useSettingsStore.getState().settings?.general.language).toBe('en-US');

    resolveLoad(stale);
    const returned = await loading;
    expect(returned.general.language).toBe('en-US');
    expect(useSettingsStore.getState().settings?.general.language).toBe('en-US');
  });
});
