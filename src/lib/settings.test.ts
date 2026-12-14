import { describe, expect, it } from 'vitest';

import { mergeSettingsThreeWay } from './settings';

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
