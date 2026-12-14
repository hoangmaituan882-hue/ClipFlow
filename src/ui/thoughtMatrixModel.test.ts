import { describe, expect, it } from 'vitest';

import {
  bayer4Threshold,
  buildPairedDots,
  buildThoughtProfile,
  evalLiveBayerField,
  evalRibbonDot,
  evalScanBandIntensity,
  extractReasoningSteps,
  hashSeed,
  mapStepRanges,
} from './thoughtMatrixModel';

describe('thoughtMatrixModel', () => {
  it('extracts structured steps from multi-paragraph and bold-headed reasoning text', () => {
    const raw = [
      '**阅读问题**：用户想对比夜班火车和直飞的性价比。',
      '',
      '**查询时刻表**：比对巴黎到维也纳的 Nightjet 与早班机。',
      '',
      '**权衡成本**：卧铺 €129 省一晚酒店，时间只多约 1 小时。',
    ].join('\n');

    const steps = extractReasoningSteps(raw, true);
    expect(steps).toHaveLength(3);
    expect(steps[0]!.title).toBe('阅读问题');
    expect(steps[0]!.detail).toContain('夜班火车');
    expect(steps[2]!.title).toBe('权衡成本');
  });

  it('builds bounded deterministic mountain profiles matching step count and height limits', () => {
    const steps = [
      { id: '1', title: 'Read', weight: 10 },
      { id: '2', title: 'Search', weight: 80 },
      { id: '3', title: 'Compare', weight: 35 },
    ];
    const p1 = buildThoughtProfile(steps, 22, 6, 'demo');
    const p2 = buildThoughtProfile(steps, 22, 6, 'demo');

    expect(p1).toEqual(p2);
    expect(p1).toHaveLength(22);
    for (const h of p1) {
      expect(h).toBeGreaterThanOrEqual(1);
      expect(h).toBeLessThanOrEqual(6);
    }
    // 两端山脚低收，中部高权重区峰高显著高于山脚
    expect(p1[0]).toBeLessThanOrEqual(2);
    expect(p1[p1.length - 1]).toBeLessThanOrEqual(2);
    const midAvg = (p1[10]! + p1[11]! + p1[12]!) / 3;
    expect(midAvg).toBeGreaterThan(p1[0]!);
  });

  it('maps step slices contiguously across all vertical dot rows without gaps', () => {
    const steps = [
      { id: 'a', title: 'A', weight: 1 },
      { id: 'b', title: 'B', weight: 3 },
      { id: 'c', title: 'C', weight: 2 },
    ];
    const slices = mapStepRanges(steps, 24);
    expect(slices).toHaveLength(3);
    expect(slices[0]!.startRow).toBe(0);
    expect(slices[2]!.endRow).toBe(24);
    expect(slices[1]!.startRow).toBe(slices[0]!.endRow);
    expect(slices[2]!.startRow).toBe(slices[1]!.endRow);
  });

  it('produces uniform 4x4 Bayer thresholds and bounded live density field', () => {
    const vals = new Set<number>();
    for (let r = 0; r < 4; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        const th = bayer4Threshold(c, r);
        expect(th).toBeGreaterThan(0);
        expect(th).toBeLessThan(1);
        vals.add(th);
      }
    }
    expect(vals.size).toBe(16);

    const seedInt = hashSeed('test-seed');
    for (let c = 0; c < 20; c += 1) {
      const d = evalLiveBayerField(c, 3, 20, 7, 1.2, seedInt, 40);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThanOrEqual(1);
    }
  });

  it('pairs horizontal mountain dots 1-to-1 with 90deg left-aligned vertical dots and hits exact endpoints', () => {
    const profile = [1, 3, 5, 4, 2, 1];
    const dots = buildPairedDots({
      profile,
      badgeOriginX: 10,
      badgeOriginY: 8,
      badgeStep: 3,
      badgeRows: 5,
      trackOriginX: 2,
      trackOriginY: 48,
      trackColStep: 3.5,
      trackRowStep: 4,
    });
    expect(dots).toHaveLength(1 + 3 + 5 + 4 + 2 + 1);

    // 校验所有点在展开与折回两端的精确落点，且中间态确实走出弯曲弧线
    for (const d of dots) {
      const u0 = evalRibbonDot(d, profile.length, 0, 'unfurl');
      const u1 = evalRibbonDot(d, profile.length, 1, 'unfurl');
      expect(u0.x).toBeCloseTo(d.hX, 4);
      expect(u0.y).toBeCloseTo(d.hY, 4);
      expect(u1.x).toBeCloseTo(d.vX, 4);
      expect(u1.y).toBeCloseTo(d.vY, 4);

      const f0 = evalRibbonDot(d, profile.length, 0, 'fold');
      const f1 = evalRibbonDot(d, profile.length, 1, 'fold');
      expect(f0.x).toBeCloseTo(d.vX, 4);
      expect(f0.y).toBeCloseTo(d.vY, 4);
      expect(f1.x).toBeCloseTo(d.hX, 4);
      expect(f1.y).toBeCloseTo(d.hY, 4);
    }

    // 扫描波头尾为 0，中段峰值落在 (0, 1]
    expect(evalScanBandIntensity(0, 20, 0)).toBe(0);
    expect(evalScanBandIntensity(10, 20, 1)).toBe(0);
    expect(evalScanBandIntensity(10, 20, 0.5)).toBeGreaterThan(0.5);
  });
});
