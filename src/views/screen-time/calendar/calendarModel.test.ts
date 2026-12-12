import { describe, expect, it } from 'vitest';

import type { SrSessionItem } from '@/lib/types';

import {
  buildAlignedActivityStrips,
  computeCalendarMetrics,
  computeVisibleHourRange,
  layoutLaneCards,
  sliceSessionsIntoHourRows,
} from './calendarModel';

function makeSession(over: Partial<SrSessionItem>): SrSessionItem {
  return {
    id: 1,
    appId: 10,
    exeKey: 'msedge.exe',
    appName: 'Edge',
    appIcon: null,
    appColor: null,
    titleId: 100,
    rawTitle: 'Bilibili livestream',
    subwindowName: 'Bilibili livestream',
    domain: 'live.bilibili.com',
    filePath: null,
    gitRepo: null,
    projectId: null,
    projectName: null,
    projectColor: null,
    ruleId: null,
    stage: 'distract',
    source: 'auto',
    startMs: 0,
    endMs: 0,
    durationMs: 0,
    keystrokes: 0,
    briefGlance: false,
    manualNote: null,
    ...over,
  };
}

describe('Drifty calendarModel', () => {
  const dayStart = new Date(2026, 11, 10, 0, 0, 0, 0).getTime();

  it('splits a cross-hour session accurately across consecutive hour rows', () => {
    // 14:40 -> 15:15 (35m): 20m on hour 14 + 15m on hour 15
    const s = makeSession({
      id: 42,
      stage: 'flow',
      domain: null,
      appName: 'VS Code',
      subwindowName: 'main.rs',
      startMs: dayStart + 14 * 3_600_000 + 40 * 60_000,
      endMs: dayStart + 15 * 3_600_000 + 15 * 60_000,
      durationMs: 35 * 60_000,
    });
    const blocks = sliceSessionsIntoHourRows([s], dayStart, 'productivity');
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.hour).toBe(14);
    expect(blocks[0]!.startMin).toBeCloseTo(40, 3);
    expect(blocks[0]!.endMin).toBeCloseTo(60, 3);
    expect(blocks[1]!.hour).toBe(15);
    expect(blocks[1]!.startMin).toBeCloseTo(0, 3);
    expect(blocks[1]!.endMin).toBeCloseTo(15, 3);
    expect(blocks[0]!.group).toBe('focus');
  });

  it('groups nearby sessions into aligned strips and computes Drifty inspector metrics', () => {
    const s1 = makeSession({
      id: 1,
      startMs: dayStart + 17 * 3_600_000,
      endMs: dayStart + 17 * 3_600_000 + 7 * 60_000,
      durationMs: 7 * 60_000,
      domain: 'time.jamecling.com',
      subwindowName: 'X technology timeline cartoon search',
      stage: 'distract',
    });
    const s2 = makeSession({
      id: 2,
      startMs: dayStart + 19 * 3_600_000 + 10 * 60_000,
      endMs: dayStart + 19 * 3_600_000 + 30 * 60_000,
      durationMs: 20 * 60_000,
      domain: 'live.bilibili.com',
      subwindowName: 'Bilibili livestream',
      stage: 'distract',
    });
    const strips = buildAlignedActivityStrips([s1, s2], dayStart, 'category');
    expect(strips).toHaveLength(2);
    expect(strips[0]!.startHourFloat).toBeCloseTo(17, 2);

    const metrics = computeCalendarMetrics(undefined, [s1, s2], strips);
    expect(metrics.recordedMs).toBe(27 * 60_000);
    expect(metrics.focusPct).toBe(0);
    expect(metrics.distractMs).toBe(27 * 60_000);
    expect(metrics.activityCount).toBe(2);
    expect(metrics.apps[0]!.label).toBe('live.bilibili.com');
  });

  it('folds short back-to-back micro switches into their neighboring main activity', () => {
    const base = dayStart + 19 * 3_600_000;
    const sessions: SrSessionItem[] = [
      makeSession({
        id: 1,
        appId: 1,
        appName: 'ClipFlow',
        subwindowName: 'ClipFlow',
        domain: null,
        stage: 'create',
        startMs: base,
        endMs: base + 7 * 60_000,
        durationMs: 7 * 60_000,
      }),
      makeSession({
        id: 2,
        appId: 2,
        appName: 'Antigravity',
        subwindowName: 'DATO-OCR Local Deployment',
        domain: null,
        stage: 'flow',
        startMs: base + 7 * 60_000,
        endMs: base + 8 * 60_000,
        durationMs: 60_000,
      }),
      makeSession({
        id: 3,
        appId: 1,
        appName: 'ClipFlow',
        subwindowName: 'ClipFlow',
        domain: null,
        stage: 'create',
        startMs: base + 8 * 60_000,
        endMs: base + 9 * 60_000,
        durationMs: 60_000,
      }),
      makeSession({
        id: 4,
        appId: 3,
        appName: 'drifty',
        subwindowName: 'drifty',
        domain: null,
        stage: 'browse',
        startMs: base + 9 * 60_000,
        endMs: base + 10 * 60_000,
        durationMs: 60_000,
      }),
      makeSession({
        id: 5,
        appId: 2,
        appName: 'Antigravity',
        subwindowName: 'DATO-OCR Local Deployment',
        domain: null,
        stage: 'flow',
        startMs: base + 10 * 60_000,
        endMs: base + 10 * 60_000 + 22_000,
        durationMs: 22_000,
      }),
    ];

    const strips = buildAlignedActivityStrips(sessions, dayStart, 'category');
    expect(strips).toHaveLength(1);
    expect(strips[0]!.title).toBe('ClipFlow');
    expect(strips[0]!.foldedCount).toBe(2); // Antigravity + drifty
    expect(strips[0]!.durationMs).toBe(10 * 60_000 + 22_000);
    expect(strips[0]!.subItems).toHaveLength(3);
  });

  it('crops empty midnight/idle hours in compact mode while keeping a balanced minimum window', () => {
    const compact = computeVisibleHourRange([{ hour: 18 }, { hour: 19 }], 'compact', true, 19);
    expect(compact.hours.length).toBeGreaterThanOrEqual(6);
    expect(compact.startHour).toBeGreaterThanOrEqual(14);
    expect(compact.endHour).toBeLessThanOrEqual(22);

    const full = computeVisibleHourRange([{ hour: 18 }], 'full', true, 19);
    expect(full.hours).toHaveLength(24);
    expect(full.startHour).toBe(0);
    expect(full.endHour).toBe(23);
  });

  it('places lane cards proportionally and collapses tight runs without overlap', () => {
    const base = dayStart + 14 * 3_600_000;
    const s1 = makeSession({
      id: 10,
      appId: 1,
      appName: 'VS Code',
      subwindowName: 'calendarModel.ts',
      domain: null,
      stage: 'flow',
      startMs: base,
      endMs: base + 8 * 60_000,
      durationMs: 8 * 60_000,
    });
    const s2 = makeSession({
      id: 11,
      appId: 2,
      appName: 'Figma',
      subwindowName: 'Screen Time Mockup',
      domain: null,
      stage: 'create',
      startMs: base + 8 * 60_000,
      endMs: base + 68 * 60_000,
      durationMs: 60 * 60_000,
    });

    const strips = buildAlignedActivityStrips([s1, s2], dayStart, 'category');
    const vis = computeVisibleHourRange([{ hour: 14 }, { hour: 15 }], 'compact', false, -1);
    const placed = layoutLaneCards(strips, vis, 60);
    expect(placed).toHaveLength(2);
    // 短卡 s1 (8m -> 8px) 向下方 60px 高卡 s2 借位，s2 顶部内容向下让位
    expect(placed[0]!.height).toBe(28);
    expect(placed[0]!.borrowing).toBe(true);
    expect(placed[1]!.contentOffset).toBeGreaterThan(0);
  });
});
