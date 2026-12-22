import { describe, expect, it } from 'vitest';

import {
  clampDragDelta,
  computeDragTargetIndex,
  computeSiblingShift,
  normalizeQuickTargets,
  normalizeTargetMode,
  promoteQuickTarget,
  reorderQuickTargets,
  resolveInitialTarget,
  resolvePostReorderTarget,
  resolveSwapTarget,
} from './targetLangModel';

describe('targetLangModel', () => {
  it('normalizes target mode and quick targets defensively', () => {
    expect(normalizeTargetMode(undefined)).toBe('dropdown');
    expect(normalizeTargetMode('other')).toBe('dropdown');
    expect(normalizeTargetMode('capsule')).toBe('capsule');

    expect(normalizeQuickTargets(undefined)).toEqual(['zh', 'en', 'ja']);
    expect(normalizeQuickTargets(['ja', 'zh', 'en'])).toEqual(['ja', 'zh', 'en']);
    expect(normalizeQuickTargets(['en', 'fr', 'en', ' '])).toEqual(['en', 'zh', 'ja']);
    expect(normalizeQuickTargets(['ja'])).toEqual(['ja', 'zh', 'en']);
  });

  it('resolves initial target according to Scheme A', () => {
    expect(resolveInitialTarget('capsule', ['ja', 'zh', 'en'], 'auto')).toBe('ja');
    expect(resolveInitialTarget('capsule', ['en', 'ja', 'zh'], 'ko')).toBe('en');
    expect(resolveInitialTarget('dropdown', ['ja', 'zh', 'en'], 'auto')).toBe('auto');
    expect(resolveInitialTarget('dropdown', ['ja', 'zh', 'en'], 'ko')).toBe('ko');
    expect(resolveInitialTarget('dropdown', ['ja', 'zh', 'en'], '')).toBe('auto');
  });

  it('reorders and promotes quick targets cleanly', () => {
    expect(reorderQuickTargets(['zh', 'en', 'ja'], 0, 2)).toEqual(['en', 'ja', 'zh']);
    expect(reorderQuickTargets(['zh', 'en', 'ja'], 2, 0)).toEqual(['ja', 'zh', 'en']);
    expect(reorderQuickTargets(['zh', 'en', 'ja'], 1, 2)).toEqual(['zh', 'ja', 'en']);
    expect(reorderQuickTargets(['zh', 'en', 'ja'], 1, 1)).toEqual(['zh', 'en', 'ja']);

    expect(promoteQuickTarget(['zh', 'en', 'ja'], 'ja')).toEqual(['ja', 'zh', 'en']);
    expect(promoteQuickTarget(['zh', 'en', 'ja'], 'zh')).toEqual(['zh', 'en', 'ja']);
  });

  it('computes drag slot index, sibling shifts, and rubber-band clamp', () => {
    // 3 slots, stride = 30px
    expect(computeDragTargetIndex(0, 0, 30, 3)).toBe(0);
    expect(computeDragTargetIndex(0, 14, 30, 3)).toBe(0);
    expect(computeDragTargetIndex(0, 16, 30, 3)).toBe(1);
    expect(computeDragTargetIndex(0, 48, 30, 3)).toBe(2);
    expect(computeDragTargetIndex(0, 200, 30, 3)).toBe(2);
    expect(computeDragTargetIndex(2, -16, 30, 3)).toBe(1);
    expect(computeDragTargetIndex(2, -200, 30, 3)).toBe(0);

    // Dragging slot 0 -> slot 2 shifts slots 1 and 2 left by stride
    expect(computeSiblingShift(0, 0, 2, 30)).toBe(0);
    expect(computeSiblingShift(1, 0, 2, 30)).toBe(-30);
    expect(computeSiblingShift(2, 0, 2, 30)).toBe(-30);

    // Dragging slot 2 -> slot 0 shifts slots 0 and 1 right by stride
    expect(computeSiblingShift(0, 2, 0, 30)).toBe(30);
    expect(computeSiblingShift(1, 2, 0, 30)).toBe(30);
    expect(computeSiblingShift(2, 2, 0, 30)).toBe(0);

    // Clamp keeps in-range 1:1 and gently damps out-of-range within 4px
    expect(clampDragDelta(25, 0, 30, 3)).toBe(25);
    expect(clampDragDelta(-100, 0, 30, 3)).toBeGreaterThan(-4);
    expect(clampDragDelta(-100, 0, 30, 3)).toBeLessThan(0);
    expect(clampDragDelta(160, 0, 30, 3)).toBeGreaterThan(60);
    expect(clampDragDelta(160, 0, 30, 3)).toBeLessThan(64);
  });

  it('only re-targets when slot 0 default changes after reorder', () => {
    expect(resolvePostReorderTarget(['zh', 'en', 'ja'], ['ja', 'zh', 'en'], 'en')).toEqual({
      nextTarget: 'ja',
      defaultChanged: true,
    });
    expect(resolvePostReorderTarget(['zh', 'en', 'ja'], ['zh', 'ja', 'en'], 'en')).toEqual({
      nextTarget: 'en',
      defaultChanged: false,
    });
    expect(resolvePostReorderTarget(['zh', 'en', 'ja'], ['zh', 'ja', 'en'], 'zh')).toEqual({
      nextTarget: 'zh',
      defaultChanged: false,
    });
  });

  it('resolves swap target cleanly for both dropdown and capsule modes', () => {
    expect(resolveSwapTarget('dropdown', ['zh', 'en', 'ja'], 'fr', 'zh')).toBe('fr');
    expect(resolveSwapTarget('dropdown', ['zh', 'en', 'ja'], 'auto', 'zh')).toBe('auto');

    expect(resolveSwapTarget('capsule', ['zh', 'en', 'ja'], 'en', 'zh')).toBe('en');
    expect(resolveSwapTarget('capsule', ['zh', 'en', 'ja'], 'fr', 'zh')).toBe('en');
    expect(resolveSwapTarget('capsule', ['ja', 'zh', 'en'], 'auto', 'ja')).toBe('zh');
  });
});
