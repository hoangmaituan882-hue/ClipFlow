import { describe, expect, it } from 'vitest';

import {
  buildPeriodBars,
  formatDeltaPill,
  formatReportCount,
  formatReportDistance,
  formatReportDuration,
  maskedAppLabel,
  maskedFocusAppLabel,
  stepReportAnchor,
} from './reportFormat';

describe('reportFormat', () => {
  it('formats durations, counts, and distances cleanly', () => {
    expect(formatReportDuration(0, true)).toBe('不到 1 分钟');
    expect(formatReportDuration(45 * 60, true)).toBe('45 分钟');
    expect(formatReportDuration(3 * 3600 + 12 * 60, true)).toBe('3 小时 12 分');
    expect(formatReportDuration(2 * 3600, false)).toBe('2h');

    expect(formatReportCount(9500, true)).toBe('9,500');
    expect(formatReportCount(121_000, true)).toBe('12.1 万');
    expect(formatReportDistance(379_000)).toBe('379 m');
    expect(formatReportDistance(2_400_000)).toBe('2.4 km');
  });

  it('produces neutral non-judgmental delta labels', () => {
    expect(formatDeltaPill('week', 3600, 0, true)).toBeNull();
    expect(formatDeltaPill('week', 7200, 3600, true)).toBe('比上周多 2 小时');
    expect(formatDeltaPill('month', -1800, 7200, true)).toBe('比上月少 30 分钟');
    expect(formatDeltaPill('week', 20, 3600, true)).toBe('和上周差不多');
  });

  it('anonymizes app names completely when hideApps is enabled', () => {
    const app = { stage: 'flow', displayName: 'VS Code' };
    expect(maskedAppLabel(app, 0, false, true)).toBe('VS Code');
    expect(maskedAppLabel(app, 0, true, true)).toBe('专注工具 #1');
    expect(maskedFocusAppLabel('VS Code', 'flow', true, true)).toBe('某个专注工具');
    expect(maskedFocusAppLabel('VS Code', 'flow', true, true)).not.toContain('VS Code');
  });

  it('steps week, month, and year anchors accurately', () => {
    expect(stepReportAnchor('week', '2026-12-14', -1)).toBe('2026-12-07');
    expect(stepReportAnchor('week', '2026-12-14', 1)).toBe('2026-12-21');
    expect(stepReportAnchor('month', '2026-01-15', -1)).toBe('2025-12-01');
    expect(stepReportAnchor('year', '2026-06-01', -1)).toBe('2025-06-01');
  });

  it('aggregates year reports into 12 monthly bars and month cards into weekly bars without dropping days', () => {
    const yearDays = Array.from({ length: 12 }, (_, m) => ({
      dayKey: `2026-${String(m + 1).padStart(2, '0')}-15`,
      weekday: 3,
      secs: (m + 1) * 600,
      perAppSecs: [(m + 1) * 400, (m + 1) * 100],
      otherSecs: (m + 1) * 100,
    }));
    const yearBars = buildPeriodBars({ kind: 'year', daily: yearDays }, true, 'long');
    expect(yearBars).toHaveLength(12);
    expect(yearBars[0]!.label).toBe('1月');
    expect(yearBars[11]!.label).toBe('12月');
    expect(yearBars[11]!.secs).toBe(7200);

    const monthDays = Array.from({ length: 30 }, (_, i) => ({
      dayKey: `2026-11-${String(i + 1).padStart(2, '0')}`,
      weekday: (i % 7) + 1,
      secs: 1000,
      perAppSecs: [600],
      otherSecs: 400,
    }));
    const cardBars = buildPeriodBars({ kind: 'month', daily: monthDays }, true, 'card');
    expect(cardBars).toHaveLength(5);
    expect(cardBars.reduce((acc, b) => acc + b.secs, 0)).toBe(30_000);
    expect(cardBars[0]!.label).toBe('第1周');
  });
});
