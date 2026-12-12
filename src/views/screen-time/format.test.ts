import { describe, expect, it } from 'vitest';

import {
  formatBytes,
  formatDuration,
  formatDurationLong,
  formatRelativeAgo,
  formatSignedDeltaMs,
  shiftDayKey,
  stageColorVar,
} from './format';

describe('screen-time format helpers', () => {
  it('handles zero, negative, and NaN durations safely', () => {
    expect(formatDuration(0)).toBe('0m');
    expect(formatDuration(-5000)).toBe('0m');
    expect(formatDuration(Number.NaN)).toBe('0m');
    expect(formatDuration(15_000)).toBe('15s');
    expect(formatDuration(90 * 60_000)).toBe('1h 30m');
    expect(formatDuration(120 * 60_000)).toBe('2h');
  });

  it('formats localized long durations for zh/ja/en', () => {
    expect(formatDurationLong(0, 'zh-CN')).toBe('0分钟');
    expect(formatDurationLong(125 * 60_000, 'zh-CN')).toBe('2小时5分');
    expect(formatDurationLong(120 * 60_000, 'ja-JP')).toBe('2時間');
    expect(formatDurationLong(65 * 60_000, 'en-US')).toBe('1h 5m');
  });

  it('formats signed deltas, bytes, day stepping, and stage colors', () => {
    expect(formatSignedDeltaMs(30_000)).toBe('0m');
    expect(formatSignedDeltaMs(15 * 60_000)).toBe('+15m');
    expect(formatSignedDeltaMs(-90 * 60_000)).toBe('−1h 30m');
    expect(formatBytes(0)).toBe('0 MB');
    expect(formatBytes(120 * 1024)).toBe('120 KB');
    expect(formatBytes(12.5 * 1024 * 1024)).toBe('12.5 MB');
    expect(shiftDayKey('2026-03-01', -1)).toBe('2026-02-28');
    expect(shiftDayKey('2026-12-31', 1)).toBe('2027-01-01');
    expect(stageColorVar('flow')).toBe('var(--st-flow)');
    expect(stageColorVar('distract')).toBe('var(--st-distract)');
  });

  it('formats relative recency labels for apps list view', () => {
    const now = 1_796_990_000_000;
    expect(formatRelativeAgo(0, true, now)).toBe('—');
    expect(formatRelativeAgo(now - 25_000, true, now)).toBe('刚刚');
    expect(formatRelativeAgo(now - 11 * 60_000, true, now)).toBe('11 分钟前');
    expect(formatRelativeAgo(now - 2 * 3_600_000, true, now)).toBe('2 小时前');
    expect(formatRelativeAgo(now - 26 * 3_600_000, true, now)).toBe('昨天');
    expect(formatRelativeAgo(now - 5 * 86_400_000, false, now)).toBe('5d ago');
  });
});
