import { describe, expect, it } from 'vitest';

import {
  computeRingMeter,
  estimateCaptureFootprint,
  formatEstMb,
  normalizeSettingsSection,
  searchSettingsEntries,
} from './settingsModel';

describe('settingsModel', () => {
  it('estimates daily storage footprint accurately across dedupe and target-size presets', () => {
    const balanced = estimateCaptureFootprint({
      intervalSecs: 5,
      dedupe: 'balanced',
      imageFormat: 'webp',
      targetSizeEnabled: false,
      targetKb: 240,
    });
    const strict = estimateCaptureFootprint({
      intervalSecs: 5,
      dedupe: 'strict',
      imageFormat: 'webp',
      targetSizeEnabled: false,
      targetKb: 240,
    });
    const capped = estimateCaptureFootprint({
      intervalSecs: 5,
      dedupe: 'off',
      imageFormat: 'png',
      targetSizeEnabled: true,
      targetKb: 120,
    });

    expect(balanced.rawFramesPerHour).toBe(720);
    expect(balanced.keptFramesPerHour).toBeLessThan(balanced.rawFramesPerHour);
    expect(strict.netMbPer8h).toBeLessThan(balanced.netMbPer8h);
    expect(balanced.savedPct).toBeGreaterThan(40);
    expect(capped.estFrameKb).toBe(120);
    expect(capped.savedPct).toBe(0);
    expect(formatEstMb(1536)).toBe('1.5 GB');
    expect(formatEstMb(320)).toBe('320 MB');
  });

  it('normalizes legacy and section aliases cleanly', () => {
    expect(normalizeSettingsSection('ai-settings')).toBe('ai');
    expect(normalizeSettingsSection('pulse')).toBe('telemetry');
    expect(normalizeSettingsSection('island')).toBe('focus');
    expect(normalizeSettingsSection('unknown')).toBe('recording');
  });

  it('computes ring meter tones at 65% and 85% thresholds', () => {
    expect(computeRingMeter(20, 100)).toEqual({ pct: 20, tone: 'accent' });
    expect(computeRingMeter(70, 100)).toEqual({ pct: 70, tone: 'warn' });
    expect(computeRingMeter(91, 100)).toEqual({ pct: 91, tone: 'danger' });
    expect(computeRingMeter(10, 0)).toEqual({ pct: 0, tone: 'accent' });
  });

  it('searches Chinese and English settings entries across sections', () => {
    const ocrHits = searchSettingsEntries('硅基流动', true);
    expect(ocrHits.some((e) => e.section === 'ai')).toBe(true);

    const blurHits = searchSettingsEntries('blur', false);
    expect(blurHits.some((e) => e.section === 'privacy')).toBe(true);

    expect(searchSettingsEntries('   ', true)).toEqual([]);
  });
});
