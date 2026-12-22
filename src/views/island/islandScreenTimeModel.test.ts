import { describe, expect, it } from 'vitest';

import type { IslandBucket, IslandScreenTimeDashboard } from '@/lib/types';

import {
  buildBucketMap,
  computeYAxis,
  deriveDashboardMetrics,
  deriveHeroPreview,
  deriveScopeMetrics,
  formatHourRange,
  formatStDuration,
  shiftAnchorDayKey,
  type IslandChartSelection,
} from './islandScreenTimeModel';

const EMPTY_SEL: IslandChartSelection = {
  lockedBucketKey: null,
  lockedWeekBandId: null,
  hoveredBucketKey: null,
  hoveredCategory: null,
  lockedCategory: null,
};

function makeDayBucket(
  key: string,
  index: number,
  weekday: number,
  prodMin: number,
  browsingMin: number,
  unlocks = 4,
  switches = 120,
  longestMin = 30,
  longestApp = 'Claude',
): IslandBucket {
  const prod = prodMin * 60_000;
  const browse = browsingMin * 60_000;
  const total = prod + browse;
  return {
    key,
    index,
    weekday,
    isCurrent: false,
    cats: {
      productivityMs: prod,
      socialMs: 0,
      browsingMs: browse,
      entertainmentMs: 0,
      otherMs: 0,
      totalMs: total,
    },
    unlocks,
    firstActiveMs: total > 0 ? Date.UTC(2026, 11, index, 2, 42) : null,
    switches,
    longestFocusMs: longestMin * 60_000,
    longestFocusApp: total > 0 ? longestApp : null,
    apps:
      total > 0
        ? [
            {
              appId: 1,
              exeKey: 'claude.exe',
              displayName: 'Claude',
              iconRelPath: null,
              dominantColor: null,
              category: 'productivity',
              durationMs: prod,
              byCategory: {
                productivityMs: prod,
                socialMs: 0,
                browsingMs: 0,
                entertainmentMs: 0,
                otherMs: 0,
                totalMs: prod,
              },
            },
            {
              appId: 2,
              exeKey: 'chrome.exe',
              displayName: 'Google Chrome',
              iconRelPath: null,
              dominantColor: null,
              category: 'browsing',
              durationMs: browse,
              byCategory: {
                productivityMs: 0,
                socialMs: 0,
                browsingMs: browse,
                entertainmentMs: 0,
                otherMs: 0,
                totalMs: browse,
              },
            },
          ].filter((a) => a.durationMs > 0)
        : [],
  };
}

describe('islandScreenTimeModel', () => {
  it('formats compact durations and hour ranges cleanly', () => {
    expect(formatStDuration(0)).toBe('0m');
    expect(formatStDuration(46 * 60_000)).toBe('46m');
    expect(formatStDuration((3 * 60 + 14) * 60_000)).toBe('3h 14m');
    expect(formatStDuration(21 * 3_600_000)).toBe('21h');
    expect(formatHourRange(0, 'en-US')).toBe('12 AM – 1 AM');
    expect(formatHourRange(0, 'zh-CN')).toBe('00:00 – 01:00');
  });

  it('clamps forward period navigation to today', () => {
    expect(shiftAnchorDayKey('2026-12-20', 'day', 1, '2026-12-20')).toBe('2026-12-20');
    expect(shiftAnchorDayKey('2026-12-20', 'day', -1, '2026-12-20')).toBe('2026-12-19');
    expect(shiftAnchorDayKey('2026-12-20', 'week', -1, '2026-12-20')).toBe('2026-12-13');
    expect(shiftAnchorDayKey('2026-12-20', 'month', -1, '2026-12-20')).toBe('2026-11-01');
  });

  it('computes clean even-hour Y axis scales for week/month and fixed 60m for day', () => {
    const dayAxis = computeYAxis('day', []);
    expect(dayAxis).toEqual({ maxMs: 3_600_000, topLabel: '60m', midLabel: '30m' });

    const b1 = makeDayBucket('2026-12-07', 7, 1, 240, 210); // 7.5h -> ceiling 8h
    const weekAxis = computeYAxis('week', [b1]);
    expect(weekAxis).toEqual({ maxMs: 8 * 3_600_000, topLabel: '8h', midLabel: '4h' });
  });

  it('filters category highlights and drills down into locked week-bands and days in 0ms', () => {
    const mon = makeDayBucket('2026-12-07', 7, 1, 160, 210, 14, 866, 46, 'Claude');
    const tue = makeDayBucket('2026-12-08', 8, 2, 60, 45, 2, 54, 15, 'Google Chrome');
    const dec1 = makeDayBucket('2026-12-01', 1, 2, 120, 180, 10, 300, 112, 'Google Chrome');

    const dash: IslandScreenTimeDashboard = {
      mode: 'month',
      anchorDayKey: '2026-12-08',
      startDayKey: '2026-12-01',
      endDayKey: '2026-12-31',
      todayDayKey: '2026-12-08',
      currentHour: 3,
      canGoNext: false,
      totals: {
        productivityMs: 340 * 60_000,
        socialMs: 0,
        browsingMs: 435 * 60_000,
        entertainmentMs: 0,
        otherMs: 0,
        totalMs: 775 * 60_000,
      },
      dailyAvgMs: Math.round((775 * 60_000) / 3),
      activeDays: 3,
      prevAvgMs: 300 * 60_000,
      deltaPct: -14,
      unlocks: 26,
      firstActiveMs: null,
      switches: 1220,
      longestFocusMs: 112 * 60_000,
      longestFocusApp: 'Google Chrome',
      longestFocusDayKey: '2026-12-01',
      buckets: [dec1, mon, tue],
      weekBands: [
        { id: '1–5', startDay: 1, endDay: 5, startDayKey: '2026-12-01', endDayKey: '2026-12-05', isCurrent: false },
        { id: '6–12', startDay: 6, endDay: 12, startDayKey: '2026-12-06', endDayKey: '2026-12-12', isCurrent: true },
      ],
      apps: [],
    };

    // 锁定 6–12 周区间：仅聚合 mon + tue，解锁 16（8/天），最长专注回落到 mon 的 46m Claude
    const bandView = deriveDashboardMetrics(dash, { ...EMPTY_SEL, lockedWeekBandId: '6–12' });
    expect(bandView.hasLockedSlice).toBe(true);
    expect(bandView.heroTotalMs).toBe((370 + 105) * 60_000);
    expect(bandView.heroMs).toBe(Math.round(((370 + 105) * 60_000) / 2));
    expect(bandView.unlocksMain).toBe(8);
    expect(bandView.unlocksSubTotal).toBe(16);
    expect(bandView.longestFocusMs).toBe(46 * 60_000);
    expect(bandView.longestFocusApp).toBe('Claude');
    expect(bandView.appRows.map((a) => a.displayName)).toEqual(['Google Chrome', 'Claude']);

    // 在 6–12 基础上再悬停 Productivity 分类：右侧只剩 Claude
    const catView = deriveDashboardMetrics(dash, {
      ...EMPTY_SEL,
      lockedWeekBandId: '6–12',
      hoveredCategory: 'productivity',
    });
    expect(catView.appRows).toHaveLength(1);
    expect(catView.appRows[0]?.displayName).toBe('Claude');
    expect(catView.heroTotalMs).toBe(220 * 60_000);
    // 6–12 周区间的均值线应使用该周内的效率均值（220m / 2 = 110m）
    expect(catView.avgLineMs).toBe(110 * 60_000);

    // Week 视图锁定单日时，avg 虚线应保持整周日均以便与该日柱高对照（对齐参考视频 p5）
    const weekDash: IslandScreenTimeDashboard = {
      ...dash,
      mode: 'week',
      totals: {
        productivityMs: 220 * 60_000,
        socialMs: 0,
        browsingMs: 255 * 60_000,
        entertainmentMs: 0,
        otherMs: 0,
        totalMs: 475 * 60_000,
      },
      activeDays: 2,
      dailyAvgMs: Math.round((475 * 60_000) / 2),
      buckets: [mon, tue],
      weekBands: [],
    };
    const lockedMon = deriveDashboardMetrics(weekDash, {
      ...EMPTY_SEL,
      lockedBucketKey: '2026-12-07',
    });
    expect(lockedMon.isSingleDayScope).toBe(true);
    expect(lockedMon.heroMs).toBe(370 * 60_000);
    expect(lockedMon.avgLineMs).toBe(Math.round((475 * 60_000) / 2));
    expect(lockedMon.hasLockedSlice).toBe(true);

    // 悬停单柱预览应仅通过 O(1) deriveHeroPreview 覆盖顶部数值，与 deriveDashboardMetrics 完全等价且复用同一 scope 对象
    const bucketMap = buildBucketMap(weekDash.buckets);
    const scope = deriveScopeMetrics(
      weekDash,
      { lockedBucketKey: null, lockedWeekBandId: null, activeCategory: null },
      bucketMap,
    );
    const hoverTue = deriveHeroPreview(weekDash, scope, '2026-12-08', bucketMap);
    const fullHoverTue = deriveDashboardMetrics(weekDash, { ...EMPTY_SEL, hoveredBucketKey: '2026-12-08' });
    expect(hoverTue.heroMs).toBe(fullHoverTue.heroMs);
    expect(hoverTue.heroTotalMs).toBeNull();
    expect(hoverTue.heroContext).toEqual(fullHoverTue.heroContext);
  });
});
