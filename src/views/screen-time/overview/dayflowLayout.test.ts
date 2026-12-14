import { describe, expect, it } from 'vitest';

import {
  allocateColumnHeights,
  buildDayChronoRuns,
  squarifyLayout,
  tokenizeBoldMetrics,
  truncateSvgLabel,
} from './dayflowLayout';

describe('dayflowLayout helpers', () => {
  it('squarifyLayout preserves total 100% area and handles empty inputs', () => {
    expect(squarifyLayout([])).toEqual([]);
    const rects = squarifyLayout(
      [
        { id: 'a', value: 60, data: 'Coding' },
        { id: 'b', value: 25, data: 'Research' },
        { id: 'c', value: 10, data: 'Review' },
        { id: 'd', value: 5, data: 'Chat' },
      ],
      1.4,
    );
    expect(rects).toHaveLength(4);
    const totalArea = rects.reduce((acc, r) => acc + (r.w * r.h) / 100, 0);
    expect(totalArea).toBeCloseTo(100, 1);
    for (const r of rects) {
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.y).toBeGreaterThanOrEqual(0);
      expect(r.x + r.w).toBeLessThanOrEqual(100.1);
      expect(r.y + r.h).toBeLessThanOrEqual(100.1);
    }
  });

  it('buildDayChronoRuns merges contiguous identical stages along hours', () => {
    const runs = buildDayChronoRuns(
      [
        { dayKey: '2026-12-11', dayLabel: 'Fri', hour: 9, activeMs: 30 * 60_000, focusMs: 28 * 60_000, distractMs: 0, balance: 0.9 },
        { dayKey: '2026-12-11', dayLabel: 'Fri', hour: 10, activeMs: 40 * 60_000, focusMs: 36 * 60_000, distractMs: 0, balance: 0.8 },
        { dayKey: '2026-12-11', dayLabel: 'Fri', hour: 11, activeMs: 20 * 60_000, focusMs: 0, distractMs: 18 * 60_000, balance: -0.9 },
      ],
      8,
      20,
    );
    expect(runs).toEqual([
      { startHour: 9, endHour: 11, stage: 'flow', activeMs: 70 * 60_000 },
      { startHour: 11, endHour: 12, stage: 'distract', activeMs: 20 * 60_000 },
    ]);
  });

  it('tokenizeBoldMetrics bolds clocks, durations, percentages, and counts', () => {
    const spans = tokenizeBoldMetrics('从 14:30 开始，持续 1小时20分，专注度 83.5%，切屏 4 次。');
    const boldTexts = spans.filter((s) => s.bold).map((s) => s.text);
    expect(boldTexts).toEqual(['14:30', '1小时20分', '83.5%', '4 次']);
  });

  it('allocateColumnHeights guarantees minHeight without overflowing usableH', () => {
    const bands = allocateColumnHeights([92, 58, 49, 47, 7, 3, 2], 240, 22, 8);
    expect(bands).toHaveLength(7);
    for (const b of bands) {
      expect(b.h).toBeGreaterThanOrEqual(21.9);
    }
    const last = bands[bands.length - 1]!;
    expect(last.y + last.h).toBeCloseTo(240, 2);
  });

  it('truncateSvgLabel adds ellipsis cleanly for long names', () => {
    expect(truncateSvgLabel('ClipFlow', 14)).toBe('ClipFlow');
    expect(truncateSvgLabel('Tabbit Browser', 13)).toMatch(/…$/);
  });
});
