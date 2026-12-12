import { describe, expect, it } from 'vitest';

import {
  buildRulerColumns,
  countRecordedDays,
  fmtSize,
  largestRemainderTenths,
  MIN_HISTORY_DAYS,
  projectRunway,
} from './storageModel';

describe('storageModel', () => {
  it('formats sizes cleanly across B/KB/MB/GB', () => {
    expect(fmtSize(512)).toBe('512 B');
    expect(fmtSize(240 * 1024)).toBe('240 KB');
    expect(fmtSize(575.4 * 1024 * 1024)).toBe('575.4 MB');
    expect(fmtSize(9.63 * 1024 * 1024 * 1024)).toBe('9.63 GB');
  });

  it('guarantees largest-remainder percentages sum to 100.0%', () => {
    const tenths = largestRemainderTenths([333, 333, 333]);
    expect(tenths.reduce((a, b) => a + b, 0)).toBe(1000);
    expect(tenths).toEqual([334, 333, 333]);
  });

  it('pads ruler columns to 14 days with future placeholders when history is short', () => {
    const days = [
      {
        day: '2026-12-03',
        count: 120,
        bytes: 80_000_000,
        rawCount: 120,
        rawBytes: 80_000_000,
        compressedCount: 0,
        compressedBytes: 0,
        starredCount: 0,
      },
      {
        day: '2026-12-11',
        count: 2596,
        bytes: 4_300_000_000,
        rawCount: 2596,
        rawBytes: 4_300_000_000,
        compressedCount: 0,
        compressedBytes: 0,
        starredCount: 2,
      },
    ];
    expect(countRecordedDays(days, '2026-12-11')).toBe(9);
    const cols = buildRulerColumns(days, '2026-12-11', 'all', {
      compressAfterDays: 30,
      compressTargetKb: 240,
      expireAfterDays: 0,
      keepStarred: true,
      autoMaintenance: false,
    });
    expect(cols.length).toBe(MIN_HISTORY_DAYS);
    expect(cols.filter((c) => c.future).length).toBe(5);
    expect(cols[8]?.today).toBe(true);
  });

  it('reports insufficient runway before 14 days and projects days afterwards', () => {
    const policy = {
      compressAfterDays: 30,
      compressTargetKb: 240,
      expireAfterDays: 0,
      keepStarred: true,
      autoMaintenance: false,
    };
    expect(
      projectRunway({
        recordedDays: 9,
        freeBytes: 35 * 1024 ** 3,
        rate: { windowDays: 8, framesPerDay: 440, bytesPerDay: 697 * 1024 ** 2 },
        policy,
      }),
    ).toEqual({ kind: 'insufficient', recordedDays: 9 });

    const est = projectRunway({
      recordedDays: 20,
      freeBytes: 30 * 1024 ** 3,
      rate: { windowDays: 20, framesPerDay: 400, bytesPerDay: 500 * 1024 ** 2 },
      policy,
    });
    expect(est.kind).toBe('days');
    if (est.kind === 'days') {
      expect(est.days).toBeGreaterThan(200);
    }
  });
});
