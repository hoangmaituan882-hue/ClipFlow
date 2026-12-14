import { describe, expect, it } from 'vitest';

import type { SrSessionItem } from '@/lib/types';

import { type ProductivityGroup } from './calendar/calendarModel';
import { filterCalendarSessions } from './calendar/DriftyCalendarPage';
import { computeStageTotalsUnion, localDayBoundsMs } from './format';
import {
  buildManualSubmitPayload,
  doesRangeEndNextDay,
  formatTimeInput,
  timeInputToDayMs,
} from './ScreenTimeModals';
import { resolveMidnightDayRollover } from './useScreenTimeState';

function mkSession(overrides: Partial<SrSessionItem>): SrSessionItem {
  return {
    id: 1,
    startMs: 0,
    endMs: 60_000,
    durationMs: 60_000,
    appId: 1,
    exeKey: 'code.exe',
    appName: 'VS Code',
    appIcon: null,
    appColor: null,
    titleId: 1,
    rawTitle: 'main.rs - DATO-OCR',
    subwindowName: 'main.rs',
    domain: null,
    filePath: null,
    gitRepo: null,
    stage: 'flow',
    projectId: 'proj-1',
    projectName: 'DATO',
    projectColor: '#2f6fe4',
    ruleId: null,
    source: 'auto',
    manualNote: null,
    manualTag: null,
    keystrokes: 0,
    briefGlance: false,
    ...overrides,
  };
}

describe('Stage 4 frontend alignment (P2-10)', () => {
  it('computes real local midnight-to-midnight day bounds', () => {
    const { start, end } = localDayBoundsMs('2026-12-12');
    const sDate = new Date(start);
    const eDate = new Date(end);
    expect(sDate.getFullYear()).toBe(2026);
    expect(sDate.getMonth()).toBe(11);
    expect(sDate.getDate()).toBe(12);
    expect(sDate.getHours()).toBe(0);
    expect(eDate.getFullYear()).toBe(2026);
    expect(eDate.getMonth()).toBe(11);
    expect(eDate.getDate()).toBe(13);
    expect(eDate.getHours()).toBe(0);
  });

  it('computes union stage totals without double-counting overlapping sessions', () => {
    const t0 = 1_000_000;
    const sessions = [
      mkSession({ id: 1, startMs: t0, endMs: t0 + 60_000, stage: 'flow' }),
      mkSession({ id: 2, startMs: t0 + 30_000, endMs: t0 + 90_000, stage: 'distract' }),
      mkSession({ id: 3, startMs: t0 + 90_000, endMs: t0 + 120_000, stage: 'away' }),
    ];
    const full = computeStageTotalsUnion(sessions, t0, t0 + 200_000);
    expect(full.flowMs).toBe(60_000);
    expect(full.distractMs).toBe(30_000);
    expect(full.activeMs).toBe(90_000);

    const zoomed = computeStageTotalsUnion(sessions, t0 + 30_000, t0 + 90_000);
    expect(zoomed.flowMs).toBe(30_000);
    expect(zoomed.distractMs).toBe(30_000);
    expect(zoomed.activeMs).toBe(60_000);
  });

  it('rolls over today across midnight while keeping historical days pinned', () => {
    expect(resolveMidnightDayRollover('2026-12-12', '2026-12-12', '2026-12-13')).toBe('2026-12-13');
    expect(resolveMidnightDayRollover('2026-12-10', '2026-12-12', '2026-12-13')).toBe('2026-12-10');
    expect(resolveMidnightDayRollover('2026-12-12', '2026-12-12', '2026-12-12')).toBe('2026-12-12');
  });

  it('applies searchQuery and selectedProjectId consistently in calendar filter helper', () => {
    const sessions = [
      mkSession({ id: 1, appName: 'VS Code', subwindowName: 'storage.rs', projectId: 'proj-1', stage: 'flow' }),
      mkSession({ id: 2, appName: 'Chrome', subwindowName: 'Docs', domain: 'docs.rs', projectId: 'proj-2', stage: 'browse' }),
      mkSession({ id: 3, appName: 'Away', stage: 'away', projectId: 'proj-1' }),
    ];
    const allGroups = new Set<ProductivityGroup>(['focus', 'neutral', 'distract']);

    const byProj = filterCalendarSessions(sessions, {
      selectedProjectId: 'proj-1',
      searchQuery: '',
      activeGroups: allGroups,
    });
    expect(byProj.map((s) => s.id)).toEqual([1]);

    const bySearch = filterCalendarSessions(sessions, {
      selectedProjectId: null,
      searchQuery: 'docs.rs',
      activeGroups: allGroups,
    });
    expect(bySearch.map((s) => s.id)).toEqual([2]);
  });

  it('supports editing 23:30-00:00 manual sessions without rewriting timestamps and supports clearing project/tag (B6)', () => {
    const startMs = timeInputToDayMs('2026-12-12', '23:30', 0);
    const endMs = timeInputToDayMs('2026-12-12', '00:00', 1);
    expect(doesRangeEndNextDay(startMs, endMs)).toBe(true);
    expect(formatTimeInput(startMs)).toBe('23:30');
    expect(formatTimeInput(endMs)).toBe('00:00');

    // 仅改备注并清空 projectId / manualTag：省略 startMs & endMs，显式传 null 清空
    const res = buildManualSubmitPayload({
      dayKey: '2026-12-12',
      startTime: '23:30',
      endTime: '00:00',
      endsNextDay: true,
      stage: 'away',
      note: '跨零点休息（更新备注）',
      manualTag: '',
      projectId: '',
      fillGapsOnly: true,
      isZh: true,
      editing: {
        id: 42,
        startMs,
        endMs,
        projectId: 'proj-1',
        manualTag: 'sleep',
      },
    });
    expect(res.kind).toBe('update');
    if (res.kind === 'update') {
      expect(res.payload.sessionId).toBe(42);
      expect(res.payload.startMs).toBeUndefined();
      expect(res.payload.endMs).toBeUndefined();
      expect(res.payload.projectId).toBeNull();
      expect(res.payload.manualTag).toBeNull();
      expect(res.payload.note).toBe('跨零点休息（更新备注）');
    }

    // 未改动 projectId / manualTag 时省略对应字段
    const untouched = buildManualSubmitPayload({
      dayKey: '2026-12-12',
      startTime: '23:30',
      endTime: '00:00',
      endsNextDay: true,
      stage: 'flow',
      note: '改分期',
      manualTag: 'sleep',
      projectId: 'proj-1',
      fillGapsOnly: true,
      isZh: true,
      editing: {
        id: 42,
        startMs,
        endMs,
        projectId: 'proj-1',
        manualTag: 'sleep',
      },
    });
    expect(untouched.kind).toBe('update');
    if (untouched.kind === 'update') {
      expect('projectId' in untouched.payload).toBe(false);
      expect('manualTag' in untouched.payload).toBe(false);
    }
  });

  it('supports creating and editing cross-midnight 23:30 to next-day 00:30 manual entries (B6)', () => {
    const created = buildManualSubmitPayload({
      dayKey: '2026-12-12',
      startTime: '23:30',
      endTime: '00:30',
      endsNextDay: true,
      stage: 'away',
      note: '深夜阅读',
      manualTag: 'reading',
      projectId: '',
      fillGapsOnly: true,
      isZh: true,
      editing: null,
    });
    expect(created.kind).toBe('create');
    if (created.kind === 'create') {
      expect(created.payload.endMs - created.payload.startMs).toBe(60 * 60_000);
      expect(doesRangeEndNextDay(created.payload.startMs, created.payload.endMs)).toBe(true);
    }

    // 编辑已有记录（含非零秒/毫秒）改为次日 00:30，以及仅改备注保留原秒级时间戳（B6）
    const existingStartWithSec = timeInputToDayMs('2026-12-12', '23:30', 0) + 17_450;
    const existingEndWithSec = timeInputToDayMs('2026-12-12', '23:55', 0) + 8_200;
    const editedCrossMidnight = buildManualSubmitPayload({
      dayKey: '2026-12-12',
      startTime: '23:30',
      endTime: '00:30',
      endsNextDay: true,
      stage: 'away',
      note: '延长到次日零点半',
      manualTag: 'reading',
      projectId: '',
      fillGapsOnly: true,
      isZh: true,
      editing: {
        id: 88,
        startMs: existingStartWithSec,
        endMs: existingEndWithSec,
        projectId: null,
        manualTag: 'reading',
      },
    });
    expect(editedCrossMidnight.kind).toBe('update');
    if (editedCrossMidnight.kind === 'update') {
      expect(editedCrossMidnight.payload.sessionId).toBe(88);
      expect((editedCrossMidnight.payload.endMs ?? 0) - (editedCrossMidnight.payload.startMs ?? 0)).toBe(
        60 * 60_000,
      );
      expect(editedCrossMidnight.payload.conflictPolicy).toBe('fill_gaps_only');
    }

    const editedNoteKeepSubMin = buildManualSubmitPayload({
      dayKey: '2026-12-12',
      startTime: '23:30',
      endTime: '23:55',
      endsNextDay: false,
      stage: 'away',
      note: '仅改备注保留秒毫秒',
      manualTag: 'reading',
      projectId: '',
      fillGapsOnly: true,
      isZh: true,
      editing: {
        id: 88,
        startMs: existingStartWithSec,
        endMs: existingEndWithSec,
        projectId: null,
        manualTag: 'reading',
      },
    });
    expect(editedNoteKeepSubMin.kind).toBe('update');
    if (editedNoteKeepSubMin.kind === 'update') {
      expect(editedNoteKeepSubMin.payload.startMs).toBeUndefined();
      expect(editedNoteKeepSubMin.payload.endMs).toBeUndefined();
    }

    // 未勾选次日时 23:30 -> 00:30 正确拦截提示
    const invalid = buildManualSubmitPayload({
      dayKey: '2026-12-12',
      startTime: '23:30',
      endTime: '00:30',
      endsNextDay: false,
      stage: 'away',
      note: '深夜阅读',
      manualTag: '',
      projectId: '',
      fillGapsOnly: true,
      isZh: true,
      editing: null,
    });
    expect(invalid.kind).toBe('error');
  });
});
