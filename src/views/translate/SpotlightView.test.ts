import { describe, expect, it } from 'vitest';

import {
  computeSpotlightBounds,
  computeTargetWindowHeight,
  needsWindowResize,
} from './SpotlightView';

describe('SpotlightView window sizing helpers', () => {
  it('computes screen-safe window and results bounds across monitor heights', () => {
    const hd = computeSpotlightBounds(1040);
    expect(hd.maxWindowHeight).toBe(Math.floor(1040 * 0.74));
    expect(hd.maxResultsHeight + 68 + 20 + 32 + 2).toBeLessThanOrEqual(hd.maxWindowHeight);

    const small = computeSpotlightBounds(600);
    expect(small.maxWindowHeight).toBe(444);
    expect(small.maxResultsHeight).toBe(Math.max(180, 444 - 68 - 20 - 32 - 4));
  });

  it('rounds panel height up with padding + subpixel guard and clamps to max window height', () => {
    // 空输入栏（68px）加上下边距 52px + 2px 舍入余量
    expect(computeTargetWindowHeight(68, 1080)).toBe(122);
    // 非整数高度向上取整
    expect(computeTargetWindowHeight(214.3, 1080)).toBe(215 + 52 + 2);
    // 超长内容封顶在屏幕安全高度内
    const { maxWindowHeight } = computeSpotlightBounds(900);
    expect(computeTargetWindowHeight(1500, 900)).toBe(maxWindowHeight);
  });

  it('never skips resize when actual viewport height is even 1px shorter than target', () => {
    expect(needsWindowResize(260, 260, 259, false)).toBe(true);
    expect(needsWindowResize(260, 260, 258, false)).toBe(true);
    expect(needsWindowResize(260, 260, 260, false)).toBe(false);
    expect(needsWindowResize(260, 260, 262, false)).toBe(false);
    expect(needsWindowResize(260, 260, 265, false)).toBe(true);
    expect(needsWindowResize(260, 220, 260, false)).toBe(true);
    expect(needsWindowResize(260, 260, 260, true)).toBe(true);
  });
});
