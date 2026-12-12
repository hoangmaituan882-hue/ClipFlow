import { describe, expect, it } from 'vitest';

import type { PulseCategoriesFile, PulseMetricPoint, PulseRangeSnapshot } from '@/lib/types';

import {
  analyzePulseRange,
  buildContinuousSegments,
  computeTimeTicks,
  resolveSpanCategory,
  UNCATEGORIZED_ID,
} from './pulseModel';

const SAMPLE_CATEGORIES: PulseCategoriesFile = {
  version: 1,
  categories: [
    { id: 'work', name: '工作', color: '#5b8def' },
    { id: 'dev', name: '开发编程', parent_id: 'work' },
    { id: 'browsing', name: '网页浏览', color: '#46a6b8' },
    { id: 'video', name: '影音视频', color: '#d88c58' },
  ],
  rules: [
    { exe: 'chrome.exe', category_id: 'browsing' },
    { domain: 'bilibili.com', category_id: 'video' },
    { exe: 'code.exe', category_id: 'dev' },
  ],
};

describe('pulseModel', () => {
  it('prioritizes domain/title rules over generic exe rules and inherits parent color', () => {
    const chrome = {
      id: 1,
      exeKey: 'chrome.exe',
      displayName: 'Chrome',
      iconRelPath: null,
      dominantColor: null,
    };
    const code = {
      id: 2,
      exeKey: 'Code.exe',
      displayName: 'VS Code',
      iconRelPath: null,
      dominantColor: null,
    };

    const bili = resolveSpanCategory(chrome, 'B站视频', 'bilibili.com', SAMPLE_CATEGORIES, true);
    expect(bili.id).toBe('video');
    expect(bili.color).toBe('#d88c58');

    const docs = resolveSpanCategory(chrome, 'MDN Docs', 'developer.mozilla.org', SAMPLE_CATEGORIES, true);
    expect(docs.id).toBe('browsing');

    const dev = resolveSpanCategory(code, 'pulse.rs', null, SAMPLE_CATEGORIES, true);
    expect(dev.id).toBe('dev');
    // 子分类未填 color 时继承父分类 work 的颜色
    expect(dev.color).toBe('#5b8def');
    expect(dev.rootId).toBe('work');

    const unknown = resolveSpanCategory(
      { id: 3, exeKey: 'mystery.exe', displayName: 'Mystery', iconRelPath: null, dominantColor: null },
      '',
      null,
      SAMPLE_CATEGORIES,
      true,
    );
    expect(unknown.id).toBe(UNCATEGORIZED_ID);
  });

  it('excludes null readings from averages and breaks continuous line segments across gaps', () => {
    const base = 1_765_000_000_000;
    const pts: PulseMetricPoint[] = [
      {
        tsMs: base,
        endMs: base + 2_000,
        cpuPct: 80,
        cpuMax: 90,
        memUsedMb: 16_000,
        memMaxMb: 16_000,
        gpuPct: null,
        gpuMax: null,
        vramUsedMb: null,
        vramMaxMb: null,
        netRxMbps: 2.0,
        netRxMax: 2.0,
        netTxMbps: null,
        netTxMax: null,
        diskReadMbps: null,
        diskReadMax: null,
        diskWriteMbps: null,
        diskWriteMax: null,
        audioOutPct: null,
        audioOutMax: null,
        audioInPct: null,
        audioInMax: null,
        batteryPct: null,
        powerState: 'ac',
        sampleMs: 2_000,
      },
      {
        tsMs: base + 2_000,
        endMs: base + 4_000,
        cpuPct: null, // 缺失读数：绝不能当 0！
        cpuMax: null,
        memUsedMb: 16_000,
        memMaxMb: 16_000,
        gpuPct: null,
        gpuMax: null,
        vramUsedMb: null,
        vramMaxMb: null,
        netRxMbps: null,
        netRxMax: null,
        netTxMbps: null,
        netTxMax: null,
        diskReadMbps: null,
        diskReadMax: null,
        diskWriteMbps: null,
        diskWriteMax: null,
        audioOutPct: null,
        audioOutMax: null,
        audioInPct: null,
        audioInMax: null,
        batteryPct: null,
        powerState: 'ac',
        sampleMs: 2_000,
      },
      {
        tsMs: base + 4_000,
        endMs: base + 6_000,
        cpuPct: 40,
        cpuMax: 50,
        memUsedMb: 16_000,
        memMaxMb: 16_000,
        gpuPct: null,
        gpuMax: null,
        vramUsedMb: null,
        vramMaxMb: null,
        netRxMbps: 4.0,
        netRxMax: 4.0,
        netTxMbps: null,
        netTxMax: null,
        diskReadMbps: null,
        diskReadMax: null,
        diskWriteMbps: null,
        diskWriteMax: null,
        audioOutPct: null,
        audioOutMax: null,
        audioInPct: null,
        audioInMax: null,
        batteryPct: null,
        powerState: 'ac',
        sampleMs: 2_000,
      },
    ];

    const segs = buildContinuousSegments(pts, (p) => p.cpuPct, 6_000);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toHaveLength(1);
    expect(segs[1]).toHaveLength(1);

    const snap: PulseRangeSnapshot = {
      startMs: base,
      endMs: base + 10_000,
      bucketMs: 2_000,
      totalRawSamples: 3,
      gpuName: null,
      memTotalMb: 32_768,
      vramTotalMb: null,
      apps: [{ id: 1, exeKey: 'code.exe', displayName: 'VS Code', iconRelPath: null, dominantColor: null }],
      activities: [
        { id: 1, startMs: base, endMs: base + 6_000, appId: 1, title: 'pulse.rs', domain: null, isAway: false },
        { id: 2, startMs: base + 6_000, endMs: base + 10_000, appId: null, title: '', domain: null, isAway: true },
      ],
      mediaSpans: [
        { id: 1, startMs: base, endMs: base + 5_000, title: 'Cornfield Chase', artist: 'Hans Zimmer', album: '', appId: 'Spotify' },
      ],
      samples: pts,
      overview: [],
      recordedDays: [],
    };

    const res = analyzePulseRange(snap, base, base + 10_000, SAMPLE_CATEGORIES, true);
    expect(res.activeMs).toBe(6_000);
    expect(res.afkMs).toBe(4_000);
    // CPU 均值 (80+40)/2 = 60，不是 (80+0+40)/3 = 40
    expect(res.metrics.cpu.average).toBeCloseTo(60, 5);
    expect(res.metrics.cpu.peak).toBe(90);
    // 电池/GPU 全空时必须为 null，而非 0
    expect(res.metrics.battery.average).toBeNull();
    expect(res.metrics.gpu.average).toBeNull();
    // 网络接收总流量 = 2 MiB/s * 2s + 4 MiB/s * 2s = 12 MiB
    expect(res.metrics.netRx.totalMiB).toBeCloseTo(12, 5);
    // 分类树正确挂在父节点「工作」下
    expect(res.categoryTree[0]?.id).toBe('work');
    expect(res.categoryTree[0]?.children[0]?.id).toBe('dev');
    expect(res.mediaEntries[0]?.durationMs).toBe(5_000);
  });

  it('produces second-level ticks when zoomed into narrow ranges and day ticks across multi-day ranges', () => {
    const base = new Date(2026, 11, 11, 21, 20, 0).getTime();
    const secTicks = computeTimeTicks(base, base + 45_000, 900, true);
    expect(secTicks.length).toBeGreaterThan(2);
    expect(secTicks.some((t) => /^\d{2}:\d{2}:\d{2}$/.test(t.label))).toBe(true);

    const multiDayTicks = computeTimeTicks(base, base + 4 * 86_400_000, 900, true);
    expect(multiDayTicks.some((t) => t.isDayBoundary)).toBe(true);
  });
});
