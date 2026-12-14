import { describe, expect, it } from 'vitest';

import {
  buildScanMosaic,
  computeFlipDelta,
  formatRecallSubtitle,
  lockDelayForRank,
  pickSpreadSlots,
  type MemoryRecallItem,
} from './memoryRecallModel';

function mkItem(id: string, title = 'App'): MemoryRecallItem {
  return { id, thumbUrl: `/img/${id}.jpg`, title };
}

describe('memoryRecallModel', () => {
  it('uses non-uniform decreasing stagger steps for organic lock waves', () => {
    const d0 = lockDelayForRank(0);
    const d1 = lockDelayForRank(1);
    const d2 = lockDelayForRank(2);
    const d3 = lockDelayForRank(3);
    expect(d0).toBe(0);
    expect(d1 - d0).toBeGreaterThan(d2 - d1);
    expect(d2 - d1).toBeGreaterThan(d3 - d2);
  });

  it('spreads matched tiles across distinct non-crossing columns in scan mosaic', () => {
    const slots = pickSpreadSlots(18, 6, 4, 'query-goa');
    expect(slots).toHaveLength(4);
    expect(new Set(slots).size).toBe(4);
    // 列号单调不减，确保 FLIP 飞行轨迹不交叉
    const cols = slots.map((s) => s % 6);
    for (let i = 1; i < cols.length; i += 1) {
      expect(cols[i]!).toBeGreaterThanOrEqual(cols[i - 1]!);
    }
  });

  it('builds deduplicated mosaic with real matched & ambient frames and adapts small corpora', () => {
    const matched = [mkItem('m1', 'VS Code'), mkItem('m2', 'Chrome'), mkItem('m3', 'Figma')];
    const ambient = [
      mkItem('m1', 'Dup'),
      mkItem('a1'),
      mkItem('a2'),
      mkItem('a3'),
      mkItem('a4'),
      mkItem('a5'),
    ];
    const res = buildScanMosaic({
      matched,
      ambient,
      cols: 6,
      rows: 3,
      maxHero: 4,
      seed: 'seed-1',
    });

    expect(res.heroItems.map((x) => x.id)).toEqual(['m1', 'm2', 'm3']);
    expect(res.tiles).toHaveLength(8); // 3 matched + 5 unique ambient
    const matchedTiles = res.tiles.filter((t) => t.matched);
    expect(matchedTiles).toHaveLength(3);
    const ids = res.tiles.map((t) => t.item?.id).filter(Boolean);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('computes safe FLIP deltas and formats corpus denominator subtitle', () => {
    const delta = computeFlipDelta(
      { left: 100, top: 80, width: 90, height: 60 },
      { left: 20, top: 10, width: 180, height: 120 },
    );
    expect(delta.sx).toBeCloseTo(0.5);
    expect(delta.sy).toBeCloseTo(0.5);
    expect(delta.dx).toBeCloseTo(35);
    expect(delta.dy).toBeCloseTo(40);

    expect(computeFlipDelta({ left: 0, top: 0, width: 0, height: 0 }, { left: 0, top: 0, width: 100, height: 100 }))
      .toEqual({ dx: 0, dy: 0, sx: 1, sy: 1 });

    const sub = formatRecallSubtitle({
      items: [mkItem('1', 'VS Code'), mkItem('2', 'Chrome')],
      totalMatchedCount: 4,
      totalCorpusCount: 12480,
      isZh: true,
    });
    expect(sub).toBe('VS Code · Chrome · 4 / 12,480 帧');
  });
});
