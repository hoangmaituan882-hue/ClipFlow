import { describe, expect, it } from 'vitest';

import {
  actionDelayForIndex,
  buildBrakingLeadRows,
  buildConveyorReelRows,
  buildReelLeadTiles,
  buildScanMosaic,
  computeFlipDelta,
  formatRecallDateLabel,
  formatRecallSubtitle,
  lockDelayForRank,
  pickSpreadSlots,
  sweepDelayForCell,
  type MemoryRecallItem,
} from './memoryRecallModel';

function mkItem(id: string, title = 'App'): MemoryRecallItem {
  return { id, thumbUrl: `/img/${id}.jpg`, title };
}

describe('memoryRecallModel', () => {
  it('uses non-uniform decreasing stagger steps for organic lock & action waves', () => {
    const d0 = lockDelayForRank(0);
    const d1 = lockDelayForRank(1);
    const d2 = lockDelayForRank(2);
    const d3 = lockDelayForRank(3);
    expect(d0).toBe(0);
    expect(d1 - d0).toBeGreaterThan(d2 - d1);
    expect(d2 - d1).toBeGreaterThan(d3 - d2);

    const a0 = actionDelayForIndex(0);
    const a1 = actionDelayForIndex(1);
    const a2 = actionDelayForIndex(2);
    const a3 = actionDelayForIndex(3);
    expect(a0).toBe(0);
    expect(a1 - a0).toBeGreaterThan(a2 - a1);
    expect(a2 - a1).toBeGreaterThan(a3 - a2);
  });

  it('aligns column sweep delays strictly left-to-right and top-to-bottom with the scanner beam', () => {
    const c0r0 = sweepDelayForCell(0, 0, 6, 580);
    const c0r2 = sweepDelayForCell(0, 2, 6, 580);
    const c3r0 = sweepDelayForCell(3, 0, 6, 580);
    const c5r0 = sweepDelayForCell(5, 0, 6, 580);
    expect(c0r0).toBeGreaterThan(0);
    expect(c0r2).toBeGreaterThan(c0r0);
    expect(c3r0).toBeGreaterThan(c0r2);
    expect(c5r0).toBeGreaterThan(c3r0);
    expect(c5r0).toBeLessThan(580);
  });

  it('spreads matched tiles across distinct non-crossing columns in scan mosaic', () => {
    const slots = pickSpreadSlots(18, 6, 4, 'query-goa');
    expect(slots).toHaveLength(4);
    expect(new Set(slots).size).toBe(4);
    // 列号单调不减，确保光束命中顺序与 FLIP 飞行轨迹不交叉
    const cols = slots.map((s) => s % 6);
    for (let i = 1; i < cols.length; i += 1) {
      expect(cols[i]!).toBeGreaterThanOrEqual(cols[i - 1]!);
    }
  });

  it('builds deduplicated mosaic with lead reel rows and monotonic matched sweep delays', () => {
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
      sweepDurationMs: 580,
    });

    expect(res.heroItems.map((x) => x.id)).toEqual(['m1', 'm2', 'm3']);
    expect(res.tiles).toHaveLength(8); // 3 matched + 5 unique ambient
    expect(res.leadTiles).toHaveLength(res.effectiveCols * 2);
    expect(res.leadTiles.every((t) => Boolean(t.item?.thumbUrl))).toBe(true);

    const matchedTiles = res.tiles.filter((t) => t.matched).sort((a, b) => a.matchRank - b.matchRank);
    expect(matchedTiles).toHaveLength(3);
    for (let i = 1; i < matchedTiles.length; i += 1) {
      expect(matchedTiles[i]!.sweepDelayMs).toBeGreaterThanOrEqual(matchedTiles[i - 1]!.sweepDelayMs);
    }
    const ids = res.tiles.map((t) => t.item?.id).filter(Boolean);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('builds deterministic reel lead tiles and falls back cleanly to skeletons when ambient is empty', () => {
    const filled = buildReelLeadTiles({
      ambient: [mkItem('a1'), mkItem('a2')],
      matched: [mkItem('m1')],
      cols: 4,
      leadRows: 2,
      seed: 'lead-seed',
    });
    expect(filled).toHaveLength(8);
    expect(filled.every((t) => t.item !== null && t.item.id !== 'm1')).toBe(true);

    const skeletons = buildReelLeadTiles({
      ambient: [],
      matched: [mkItem('m1')],
      cols: 4,
      leadRows: 2,
      seed: 'empty-seed',
    });
    expect(skeletons).toHaveLength(8);
    expect(skeletons.every((t) => t.item === null)).toBe(true);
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

  it('builds app-interleaved continuous conveyor rows with live clue flags and continuous braking slices', () => {
    const reelFrames: MemoryRecallItem[] = [
      { id: 'f1', thumbUrl: '/1.jpg', title: 'VS Code', dateLabel: '14:20' },
      { id: 'f2', thumbUrl: '/2.jpg', title: 'VS Code', dateLabel: '14:15' },
      { id: 'f3', thumbUrl: '/3.jpg', title: 'Edge', dateLabel: '昨天 21:10' },
      { id: 'f4', thumbUrl: '/4.jpg', title: 'Figma', dateLabel: '12-14 15:00' },
      { id: 'f5', thumbUrl: '/5.jpg', title: 'Terminal', dateLabel: '12-13 09:30' },
    ];
    const discovered = [reelFrames[2]!];
    const rows = buildConveyorReelRows({
      reelFrames,
      ambient: [],
      discoveredMatches: discovered,
      cols: 4,
      minRows: 4,
      seed: 'conveyor-1',
    });

    expect(rows).toHaveLength(4);
    expect(rows[0]).toHaveLength(4);
    // 相邻应用尽量错开：首行前两格不应连续都是 VS Code
    expect(rows[0]![0]!.item?.title).toBe('VS Code');
    expect(rows[0]![1]!.item?.title).not.toBe('VS Code');
    // 实时发现的线索帧带 isLiveClue 标记与时间印记
    const flat = rows.flat();
    const clueCell = flat.find((c) => c.item?.id === 'f3');
    expect(clueCell?.isLiveClue).toBe(true);
    expect(clueCell?.stampLabel).toBe('昨天 21:10');

    // 从任意行截取刹车前导带，首行与原滚带对齐且长度 = 3 + brakeRows
    const lead = buildBrakingLeadRows({ stripRows: rows, startRowIndex: 2, brakeRows: 2 });
    expect(lead).toHaveLength(5);
    expect(lead[0]!.map((c) => c.item?.id)).toEqual(rows[2]!.map((c) => c.item?.id));
  });

  it('formats same-day, yesterday, and cross-day date labels accurately', () => {
    const now = new Date(2026, 11, 16, 14, 30).getTime();
    const todayTs = new Date(2026, 11, 16, 9, 5).getTime();
    const ydayTs = new Date(2026, 11, 15, 21, 18).getTime();
    const olderTs = new Date(2026, 11, 12, 16, 4).getTime();

    expect(formatRecallDateLabel(todayTs, now, true)).toBe('09:05');
    expect(formatRecallDateLabel(ydayTs, now, true)).toBe('昨天 21:18');
    expect(formatRecallDateLabel(ydayTs, now, false)).toBe('Yday 21:18');
    expect(formatRecallDateLabel(olderTs, now, true)).toBe('12-12 16:04');
  });
});
