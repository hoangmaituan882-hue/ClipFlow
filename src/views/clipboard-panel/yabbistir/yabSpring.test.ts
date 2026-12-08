import { describe, expect, it } from 'vitest';

import { FLUID_SPRING_SNAPPY, Spring1D } from './yabSpring';

describe('Spring1D fluid retargeting', () => {
  it('converges smoothly to target without snapping', () => {
    const sp = new Spring1D(0);
    sp.setTarget(120);
    let steps = 0;
    while (sp.step(1 / 60, FLUID_SPRING_SNAPPY) && steps < 300) {
      steps += 1;
    }
    expect(steps).toBeGreaterThan(5);
    expect(steps).toBeLessThan(80);
    expect(sp.value).toBe(120);
    expect(sp.velocity).toBe(0);
  });

  it('preserves position and velocity vector when retargeted mid-flight', () => {
    const sp = new Spring1D(0);
    sp.setTarget(200);
    // Advance 4 frames (~67ms) so the spring has significant positive velocity
    for (let i = 0; i < 4; i++) sp.step(1 / 60, FLUID_SPRING_SNAPPY);

    const posBefore = sp.value;
    const velBefore = sp.velocity;
    expect(posBefore).toBeGreaterThan(20);
    expect(velBefore).toBeGreaterThan(300);

    // Mid-flight interruption: reverse target back to 0!
    sp.setTarget(0);
    // Position and velocity must not jump instantaneously
    expect(sp.value).toBe(posBefore);
    expect(sp.velocity).toBe(velBefore);

    // On the very next frame, momentum carries it slightly forward before curving back (C1 continuity)
    sp.step(1 / 120, FLUID_SPRING_SNAPPY);
    expect(sp.value).toBeGreaterThan(posBefore);

    // Eventually settles cleanly at the new target 0
    let guard = 0;
    while (sp.step(1 / 60, FLUID_SPRING_SNAPPY) && guard < 300) guard += 1;
    expect(sp.value).toBe(0);
    expect(sp.velocity).toBe(0);
  });

  it('snaps instantaneously with zero velocity', () => {
    const sp = new Spring1D(10);
    sp.setTarget(100);
    sp.step(1 / 60, FLUID_SPRING_SNAPPY);
    sp.snap(42);
    expect(sp.value).toBe(42);
    expect(sp.target).toBe(42);
    expect(sp.velocity).toBe(0);
  });
});
