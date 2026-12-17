import { describe, expect, it } from 'vitest';

import type { ScreenRecordSettings } from '@/lib/types';

import {
  applyOnboardingDraftToSettings,
  buildOnboardingSteps,
  createInitialOnboardingDraft,
} from './screenTimeOnboardingModel';

describe('screenTimeOnboardingModel', () => {
  it('omits the capture quality step when user chooses usage-only mode', () => {
    expect(buildOnboardingSteps('memory')).toEqual(['welcome', 'mode', 'capture', 'privacy', 'tips']);
    expect(buildOnboardingSteps('usage_only')).toEqual(['welcome', 'mode', 'privacy', 'tips']);
  });

  it('hydrates safe defaults on first run and preserves existing preferences on replay', () => {
    const freshDefaults = createInitialOnboardingDraft({
      enabled: true,
      captureEnabled: false,
    });
    expect(freshDefaults.mode).toBe('memory');
    expect(freshDefaults.qualityTier).toBe('compact');
    expect(freshDefaults.captureIntervalSecs).toBe(5);
    expect(freshDefaults.idleOcrAfterSecs).toBe(120);
    expect(freshDefaults.skipPrivateWindows).toBe(true);
    expect(freshDefaults.autoRedactSensitive).toBe(true);
    expect(freshDefaults.allowAiAssistant).toBe(false);

    const replayExisting = createInitialOnboardingDraft(
      {
        enabled: true,
        captureEnabled: false,
        imageQualityTier: 'high',
        captureIntervalSecs: 15,
        idleOcrAfterSecs: 0,
        skipPrivateWindows: false,
        autoRedactSensitive: true,
        allowAiAssistant: true,
        islandSync: false,
      },
      { isReplay: true },
    );
    expect(replayExisting.mode).toBe('usage_only');
    expect(replayExisting.qualityTier).toBe('high');
    expect(replayExisting.captureIntervalSecs).toBe(15);
    expect(replayExisting.idleOcrAfterSecs).toBe(0);
    expect(replayExisting.skipPrivateWindows).toBe(false);
    expect(replayExisting.allowAiAssistant).toBe(true);
    expect(replayExisting.islandSync).toBe(false);
  });

  it('applies full memory draft cleanly onto ScreenRecordSettings', () => {
    const target = {
      enabled: false,
      captureEnabled: false,
      imageQualityTier: 'lossless',
      imageFormat: 'png',
      targetSizeEnabled: true,
      captureIntervalSecs: 60,
      idleOcrAfterSecs: 0,
      skipPrivateWindows: false,
      autoRedactSensitive: false,
      allowAiAssistant: false,
      islandSync: false,
    } as Partial<ScreenRecordSettings> as ScreenRecordSettings;

    applyOnboardingDraftToSettings(target, {
      mode: 'memory',
      qualityTier: 'compact',
      captureIntervalSecs: 5,
      idleOcrAfterSecs: 120,
      skipPrivateWindows: true,
      autoRedactSensitive: true,
      allowAiAssistant: true,
      islandSync: true,
    });

    expect(target.enabled).toBe(true);
    expect(target.captureEnabled).toBe(true);
    expect(target.imageQualityTier).toBe('compact');
    expect(target.imageFormat).toBe('webp');
    expect(target.targetSizeEnabled).toBe(false);
    expect(target.captureIntervalSecs).toBe(5);
    expect(target.idleOcrAfterSecs).toBe(120);
    expect(target.skipPrivateWindows).toBe(true);
    expect(target.autoRedactSensitive).toBe(true);
    expect(target.allowAiAssistant).toBe(true);
    expect(target.islandSync).toBe(true);
  });
});
