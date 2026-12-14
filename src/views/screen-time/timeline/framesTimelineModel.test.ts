import { describe, expect, it } from 'vitest';

import type { SrFrameItem } from '@/lib/types';

import { formatHourRangeLabel, formatRecordSpan, groupFramesByHour } from './framesTimelineModel';

function makeFrame(id: number, hour: number, min: number, appId: number, appName: string): SrFrameItem {
  const tsMs = new Date(2026, 11, 12, hour, min, 0).getTime();
  return {
    id,
    tsMs,
    sessionId: null,
    appId,
    exeKey: `${appName.toLowerCase()}.exe`,
    appName,
    appIcon: null,
    appColor: null,
    subwindowName: 'main',
    domain: null,
    relPath: `screen_record/2026-12-12/${id}.webp`,
    width: 1920,
    height: 1080,
    bytes: 120_000,
    ocrText: '',
    redactionsJson: null,
    kpm: 0,
    starred: false,
    note: '',
  };
}

describe('framesTimelineModel', () => {
  it('groups frames by local hour while preserving global indices and app frequency order', () => {
    const frames = [
      makeFrame(1, 12, 40, 2, 'Browser'),
      makeFrame(2, 12, 20, 1, 'Editor'),
      makeFrame(3, 12, 10, 1, 'Editor'),
      makeFrame(4, 11, 50, 2, 'Browser'),
    ];
    const groups = groupFramesByHour(frames);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.hour).toBe(12);
    expect(groups[0]!.label).toBe('12:00 – 13:00');
    expect(groups[0]!.items.map((x) => x.globalIndex)).toEqual([0, 1, 2]);
    expect(groups[0]!.apps[0]!.appName).toBe('Editor');
    expect(groups[0]!.apps[0]!.count).toBe(2);
    expect(groups[1]!.hour).toBe(11);
    expect(groups[1]!.items[0]!.globalIndex).toBe(3);
  });

  it('formats 24h range labels and recording span strings', () => {
    expect(formatHourRangeLabel(23)).toBe('23:00 – 00:00');
    const a = new Date(2026, 11, 12, 11, 13, 0).getTime();
    const b = new Date(2026, 11, 12, 12, 9, 0).getTime();
    expect(formatRecordSpan(a, b, true)).toBe('11:13–12:09 · 56 分钟');
    expect(formatRecordSpan(null, null, true)).toBeNull();
  });
});
