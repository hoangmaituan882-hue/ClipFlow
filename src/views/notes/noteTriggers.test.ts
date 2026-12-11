import { describe, expect, it } from 'vitest';

import type { KnownAppEntry } from '@/lib/types';

import {
  extractNoteTriggerSpecs,
  formatClockMarginalia,
  formatCountdownDigits,
  formatOverdueElapsed,
  getGhostSuggestions,
  parseInlineTriggerToken,
} from './noteTriggers';

const NOW = new Date(2026, 11, 9, 11, 36, 0, 0).getTime(); // 2026-12-09 11:36:00

const APPS: KnownAppEntry[] = [
  { appKey: 'wechat', displayName: '微信', aliases: 'wechat wx weixin', lastSeenAt: NOW },
  { appKey: 'code', displayName: 'VS Code', aliases: 'code vs vsc vscode', lastSeenAt: NOW - 1000 },
  { appKey: 'msedge', displayName: 'Edge', aliases: 'msedge edge me llq', lastSeenAt: NOW - 2000 },
];

describe('noteTriggers inline parser & ghost autocomplete', () => {
  it('distinguishes @到13点 (countdown) from @15点 / @15:30 (clock)', () => {
    const to13 = parseInlineTriggerToken('@到13点', APPS, NOW);
    expect(to13).not.toBeNull();
    expect(to13?.kind).toBe('countdown');
    expect(to13?.durationMs).toBe((84) * 60_000); // 11:36 -> 13:00 = 84m
    expect(formatCountdownDigits(to13!.durationMs!)).toBe('1:24:00');

    const at15 = parseInlineTriggerToken('@15点', APPS, NOW);
    expect(at15?.kind).toBe('clock');
    expect(at15?.durationMs).toBeNull();

    const at1530 = parseInlineTriggerToken('@15:30', APPS, NOW);
    expect(at1530?.kind).toBe('clock');
    expect(at1530?.durationMs).toBeNull();
  });

  it('parses direct durations (15min, 1h, pomodoro)', () => {
    const m15 = parseInlineTriggerToken('@15min', APPS, NOW);
    expect(m15?.kind).toBe('countdown');
    expect(m15?.durationMs).toBe(15 * 60_000);

    const h1 = parseInlineTriggerToken('@1h', APPS, NOW);
    expect(h1?.kind).toBe('countdown');
    expect(h1?.durationMs).toBe(60 * 60_000);

    const pom = parseInlineTriggerToken('@番茄 25min', APPS, NOW);
    expect(pom?.kind).toBe('pomodoro');
    expect(pom?.durationMs).toBe(25 * 60_000);
  });

  it('cycles ambiguous @15 across countdown, clock, and until-clock for Tab switching', () => {
    const list = getGhostSuggestions('@15', APPS, NOW);
    const tokens = list.map((s) => s.fullToken);
    expect(tokens).toContain('@15min');
    expect(tokens).toContain('@15点');
    expect(tokens).toContain('@15:30');
    expect(tokens).toContain('@到15点');
    expect(list[0]?.fullToken).toBe('@15min');
    expect(list[0]?.ghostSuffix).toBe('min');
  });

  it('suggests countdown for @到13 and app abbreviations for @wx / @vsc', () => {
    const toList = getGhostSuggestions('@到13', APPS, NOW);
    expect(toList[0]?.fullToken).toBe('@到13点');
    expect(toList[0]?.kind).toBe('countdown');

    const wxList = getGhostSuggestions('@wx', APPS, NOW);
    expect(wxList[0]?.fullToken).toBe('@微信');
    expect(wxList[0]?.kind).toBe('app');
    expect(wxList[0]?.replaceWholeFragment).toBe(true);

    const vscList = getGhostSuggestions('@vsc', APPS, NOW);
    expect(vscList[0]?.fullToken).toBe('@VS Code');
    expect(vscList[0]?.kind).toBe('app');
  });

  it('skips checked todo lines and extracts clean trigger specs', () => {
    const md = [
      '- [x] 已完成 @15min',
      '- [ ] 泡茶 @15min',
      '- [ ] 午饭 @到13点',
      '发周报 @微信',
    ].join('\n');
    const specs = extractNoteTriggerSpecs(md, APPS, NOW);
    expect(specs).toHaveLength(3);
    expect(specs.map((s) => s.rawToken)).toEqual(['@15min', '@到13点', '@微信']);
    expect(specs[0]?.linePreview).toBe('泡茶');
    expect(specs[2]?.appKey).toBe('wechat');
  });

  it('links trailing task text after time block and formats overdue elapsed', () => {
    const specs = extractNoteTriggerSpecs('haji但，@12点30 吃饭\n@到13点 开会准备', APPS, NOW);
    expect(specs[0]?.linePreview).toBe('吃饭');
    expect(specs[1]?.linePreview).toBe('开会准备');

    expect(formatOverdueElapsed(NOW - 10_000, NOW)).toBe('现在');
    expect(formatOverdueElapsed(NOW - 4 * 60_000, NOW)).toBe('已过 4分');
    expect(formatOverdueElapsed(NOW - 75 * 60_000, NOW)).toBe('已过 1小时15分');
  });

  it('formats clock marginalia calmly within 60min', () => {
    expect(formatClockMarginalia(NOW + 90 * 60_000, NOW)).toBe('');
    expect(formatClockMarginalia(NOW + 14 * 60_000, NOW)).toBe('14分后');
    expect(formatClockMarginalia(NOW + 42_000, NOW)).toBe('42s');
    expect(formatClockMarginalia(NOW - 500, NOW)).toBe('现在');
  });
});
