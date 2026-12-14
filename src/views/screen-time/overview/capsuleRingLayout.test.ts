import { describe, expect, it } from 'vitest';

import { computeCapsuleTargets, describeCapsuleArc } from './capsuleRingLayout';

describe('capsuleRingLayout', () => {
  it('allocates non-overlapping pill arcs summing cleanly around the circle', () => {
    const targets = computeCapsuleTargets([816, 612, 423, 290, 148, 92, 55], null);
    expect(targets).toHaveLength(7);

    // 相邻弧段之间留有清晰正间距（避免圆帽相撞）
    for (let i = 0; i < targets.length - 1; i += 1) {
      const gap = targets[i + 1]!.startAngle - targets[i]!.endAngle;
      expect(gap).toBeGreaterThan(0.25);
    }

    // 最大段弧长明显大于最小段
    expect(targets[0]!.sweep).toBeGreaterThan(targets[6]!.sweep);
  });

  it('expands a small dot segment into a pill on hover while preserving total circle closure', () => {
    const weights = [816, 612, 423, 290, 148, 92, 55];
    const idle = computeCapsuleTargets(weights, null);
    const hovered = computeCapsuleTargets(weights, 6);

    expect(hovered[6]!.sweep).toBeGreaterThan(idle[6]!.sweep + 0.2);

    const idleTotal = idle.reduce((acc, t) => acc + t.sweep, 0);
    const hoveredTotal = hovered.reduce((acc, t) => acc + t.sweep, 0);
    expect(hoveredTotal).toBeCloseTo(idleTotal, 4);
  });

  it('produces valid SVG arc commands even for single-item or tiny-sweep dots', () => {
    const single = computeCapsuleTargets([1000], null);
    expect(single).toHaveLength(1);
    const d1 = describeCapsuleArc(140, 140, 104, single[0]!.startAngle, single[0]!.endAngle);
    expect(d1).toMatch(/^M [\d.-]+ [\d.-]+ A 104\.00 104\.00 0 1 1 /);

    const dDot = describeCapsuleArc(140, 140, 104, 0, 0.001);
    expect(dDot).toContain('A 104.00 104.00 0 0 1');
  });
});
