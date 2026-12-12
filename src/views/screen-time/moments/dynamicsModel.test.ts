import { describe, expect, it } from 'vitest';

import type { DynamicsSegmentRow } from '@/lib/types';

import {
  cleanSegmentTitles,
  computeAppShares,
  evenPick,
  groupSegmentsByHourDesc,
  parseEventVM,
  segStateOf,
  splitStreamPreview,
} from './dynamicsModel';

function makeSeg(overrides: Partial<DynamicsSegmentRow> = {}): DynamicsSegmentRow {
  return {
    id: 1,
    dayKey: '2026-12-11',
    startMs: new Date(2026, 11, 11, 19, 37, 0).getTime(),
    endMs: new Date(2026, 11, 11, 19, 42, 0).getTime(),
    status: 'pending',
    error: null,
    frameCount: 48,
    samplesTotal: 48,
    samples: [],
    apps: [
      {
        appId: 1,
        exeKey: 'dato.exe',
        displayName: 'DATO OCR',
        iconRelPath: null,
        dominantColor: '#3b82f6',
        frames: 25,
        durationMs: 150_000,
      },
      {
        appId: 2,
        exeKey: 'antigravity.exe',
        displayName: 'Antigravity',
        iconRelPath: null,
        dominantColor: '#10b981',
        frames: 23,
        durationMs: 140_000,
      },
    ],
    titles: [
      { appId: 1, title: 'ClipFlow', domain: null, frames: 25 },
      { appId: 2, title: 'DATO-OCR Local Deployment', domain: null, frames: 23 },
    ],
    aiProvider: null,
    aiModel: null,
    outputText: null,
    structuredJson: null,
    categories: [],
    merged: false,
    mergeAttempted: false,
    mergeForced: false,
    mergePrevId: null,
    mergeDecisionReason: null,
    usage: { requests: 0, inputChars: 0, outputChars: 0, elapsedMs: 0 },
    ...overrides,
  };
}

describe('dynamicsModel', () => {
  it('computes sorted app percentage shares from frames and falls back to duration', () => {
    const shares = computeAppShares(makeSeg());
    expect(shares).toHaveLength(2);
    expect(shares[0]?.displayName).toBe('DATO OCR');
    expect(shares[0]?.pct).toBe(52);
    expect(shares[1]?.pct).toBe(48);

    const durOnly = computeAppShares(
      makeSeg({
        frameCount: 0,
        apps: [
          { appId: 1, exeKey: 'a.exe', displayName: 'A', iconRelPath: null, dominantColor: null, frames: 0, durationMs: 300_000 },
          { appId: 2, exeKey: 'b.exe', displayName: 'B', iconRelPath: null, dominantColor: null, frames: 0, durationMs: 100_000 },
        ],
      }),
    );
    expect(durOnly[0]?.pct).toBe(75);
    expect(durOnly[1]?.pct).toBe(25);
  });

  it('parses ScreenMemo v2 structuredJson cleanly into EventVM', () => {
    const seg = makeSeg({
      status: 'completed',
      structuredJson: JSON.stringify({
        v: 2,
        title: '移植 ScreenMemo 动态页',
        overall_summary: '实现了 Rust 分段规划与 v2 AI 归纳。\n同步完善了抽屉详情。',
        steps: [
          { start_ms: 1000, end_ms: 2000, label: '写迁移脚本', detail: '创建 sr_segments', highlight: true, from_frame: '11' },
        ],
        entities: [{ type: 'project', name: 'DATO-OCR', note: '桌面应用' }],
        notes: ['复用统一 DPAPI 密钥'],
        key_actions: [{ type: 'delete', app: 'ClipFlow', ref_ms: 1500, detail: '删除旧分段' }],
        categories: ['coding'],
        frames: [{ frame: '11', note: '关键画面' }],
        originals: [
          { id: 10, start_ms: 1000, end_ms: 1500, title: '段一', overall_summary: '摘要一' },
        ],
      }),
    });
    const vm = parseEventVM(seg);
    expect(vm).not.toBeNull();
    expect(vm?.title).toBe('移植 ScreenMemo 动态页');
    expect(vm?.narrative).toHaveLength(2);
    expect(vm?.chips).toHaveLength(1);
    expect(vm?.entities[0]?.name).toBe('DATO-OCR');
    expect(vm?.flags[0]?.type).toBe('delete');
    expect(vm?.originals).toHaveLength(1);
  });

  it('groups segments reverse-chronologically by hour and aggregates frames', () => {
    const s1 = makeSeg({ id: 1, startMs: new Date(2026, 11, 11, 18, 10).getTime(), frameCount: 10 });
    const s2 = makeSeg({ id: 2, startMs: new Date(2026, 11, 11, 19, 5).getTime(), frameCount: 20 });
    const s3 = makeSeg({ id: 3, startMs: new Date(2026, 11, 11, 19, 30).getTime(), frameCount: 30 });
    const groups = groupSegmentsByHourDesc([s1, s2, s3]);
    expect(groups.map((g) => g.hour)).toEqual([19, 18]);
    expect(groups[0]?.totalFrames).toBe(50);
    expect(groups[0]?.segments.map((s) => s.id)).toEqual([3, 2]);
  });

  it('classifies live running, merging, queued, and settled segment states', () => {
    const pending = makeSeg({ id: 7, status: 'pending' });
    expect(
      segStateOf(pending, {
        running: true,
        mode: 'backfill',
        dayKey: '2026-12-11',
        activeSegmentId: 7,
        stage: 'summarizing',
        done: 0,
        total: 3,
        failed: 0,
        streamingText: '',
      }),
    ).toBe('running');
    expect(
      segStateOf(pending, {
        running: true,
        mode: 'backfill',
        dayKey: '2026-12-11',
        activeSegmentId: 8,
        stage: 'summarizing',
        done: 0,
        total: 3,
        failed: 0,
        streamingText: '',
      }),
    ).toBe('queued');
  });

  it('picks evenly distributed frames and cleans deduplicated titles', () => {
    expect(evenPick([1, 2, 3, 4, 5, 6, 7], 3)).toEqual([1, 4, 7]);
    expect(cleanSegmentTitles(makeSeg(), 2)).toEqual(['ClipFlow', 'DATO-OCR Local Deployment']);
    expect(splitStreamPreview('标题行\n正文第一句\n正文第二句')).toEqual({
      title: '标题行',
      body: '正文第一句 正文第二句',
    });
  });
});
