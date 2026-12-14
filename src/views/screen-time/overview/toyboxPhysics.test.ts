import { describe, expect, it } from 'vitest';

import { computeToyboxSizes, ToyboxWorld } from './toyboxPhysics';

describe('toyboxPhysics', () => {
  it('scales tile sizes monotonically by duration and respects canvas budget', () => {
    const sizes = computeToyboxSizes([7_200_000, 1_800_000, 300_000], 900, 230);
    expect(sizes).toHaveLength(3);
    expect(sizes[0]!).toBeGreaterThan(sizes[1]!);
    expect(sizes[1]!).toBeGreaterThan(sizes[2]!);
    expect(sizes[0]!).toBeLessThanOrEqual(66);
    expect(sizes[2]!).toBeGreaterThanOrEqual(28);

    // 40 个应用在窄屏下自动收缩不挤爆容器
    const crowded = computeToyboxSizes(
      Array.from({ length: 40 }, (_, i) => (40 - i) * 60_000),
      640,
      220,
    );
    const totalArea = crowded.reduce((acc, s) => acc + s * s, 0);
    expect(totalArea).toBeLessThanOrEqual(640 * 220 * 0.65);
  });

  it('settles dropped rigid bodies inside bounds and enters auto-sleep', () => {
    const world = new ToyboxWorld(800, 230, 'free');
    world.resetBodies([
      { id: 'a', size: 58, bucket: 0 },
      { id: 'b', size: 48, bucket: 1 },
      { id: 'c', size: 40, bucket: 2 },
      { id: 'd', size: 36, bucket: 3 },
    ]);

    for (let i = 0; i < 360; i += 1) {
      if (!world.step(1 / 60)) break;
    }

    expect(world.sleeping).toBe(true);
    for (const b of world.bodies) {
      expect(Number.isFinite(b.x)).toBe(true);
      expect(Number.isFinite(b.y)).toBe(true);
      expect(b.x).toBeGreaterThanOrEqual(b.half);
      expect(b.x).toBeLessThanOrEqual(800 - b.half);
      expect(b.y).toBeGreaterThanOrEqual(b.half);
      expect(b.y).toBeLessThanOrEqual(230 - b.half + 2);
    }
  });

  it('keeps tiles confined to their stage lane in buckets mode and supports grab/fling', () => {
    const world = new ToyboxWorld(800, 230, 'buckets');
    world.resetBodies([
      { id: 'flow-app', size: 52, bucket: 0 },
      { id: 'distract-app', size: 44, bucket: 3 },
    ]);

    for (let i = 0; i < 240; i += 1) {
      if (!world.step(1 / 60)) break;
    }

    const flow = world.bodies.find((b) => b.id === 'flow-app')!;
    const distract = world.bodies.find((b) => b.id === 'distract-app')!;
    expect(flow.x).toBeLessThan(200);
    expect(distract.x).toBeGreaterThan(600);

    // 抓取并释放可唤醒世界
    world.grab('flow-app', flow.x, flow.y);
    expect(world.sleeping).toBe(false);
    world.movePointer(flow.x + 60, flow.y - 80, 1 / 60);
    world.release();
    expect(Math.hypot(flow.vx, flow.vy)).toBeGreaterThan(100);
  });

  it('launches grounded tiles upward in a wave and settles cleanly back down', () => {
    const world = new ToyboxWorld(960, 340, 'free');
    world.resetBodies(
      [
        { id: 'a', size: 54, bucket: 0 },
        { id: 'b', size: 46, bucket: 1 },
        { id: 'c', size: 38, bucket: 2 },
      ],
      true,
    );
    expect(world.sleeping).toBe(true);
    const startY = world.bodies.map((b) => b.y);

    world.tossWave();
    expect(world.sleeping).toBe(false);

    // 约 0.35s 时积木应明显升到空中
    let minYReached = Infinity;
    for (let i = 0; i < 45; i += 1) {
      world.step(1 / 60);
      for (const b of world.bodies) {
        if (b.y < minYReached) minYReached = b.y;
      }
    }
    expect(minYReached).toBeLessThan(Math.min(...startY) - 60);

    // 继续仿真应全部回落贴地并自动休眠
    for (let i = 0; i < 420; i += 1) {
      if (!world.step(1 / 60)) break;
    }
    expect(world.sleeping).toBe(true);
  });

  it('handles a 32-app monthly pile without NaN or escaping container bounds', () => {
    const world = new ToyboxWorld(1100, 340, 'free');
    const durations = Array.from({ length: 32 }, (_, i) => (32 - i) * 300_000);
    const sizes = computeToyboxSizes(durations, 1100, 340);
    world.resetBodies(
      sizes.map((size, i) => ({ id: `m-${i}`, size, bucket: i % 4 })),
    );

    for (let i = 0; i < 480; i += 1) {
      if (!world.step(1 / 60)) break;
    }

    for (const b of world.bodies) {
      expect(Number.isFinite(b.x)).toBe(true);
      expect(Number.isFinite(b.y)).toBe(true);
      expect(Number.isFinite(b.angle)).toBe(true);
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.x).toBeLessThanOrEqual(1100);
      expect(b.y).toBeGreaterThanOrEqual(0);
      expect(b.y).toBeLessThanOrEqual(342);
    }
  });
});
