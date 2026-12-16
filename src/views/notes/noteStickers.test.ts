import { describe, expect, it } from 'vitest';
import {
  BUILTIN_STICKERS,
  computeStickerLayout,
  createAssetSticker,
  createDefaultSticker,
  normalizeSticker,
  withContextApps,
  withSticker,
} from './noteStickers';

describe('noteStickers', () => {
  it('provides 24 unique built-in SVG stickers under 40KB raw', () => {
    expect(BUILTIN_STICKERS).toHaveLength(24);
    const ids = new Set(BUILTIN_STICKERS.map((s) => s.id));
    expect(ids.size).toBe(24);
    const rawBytes = new TextEncoder().encode(BUILTIN_STICKERS.map((s) => s.svg).join('')).length;
    expect(rawBytes).toBeLessThan(40 * 1024);
  });

  it('keeps stickers inside safe margins across square, wide and tall presets', () => {
    const sticker = createDefaultSticker('dumpling');
    for (const [w, h] of [
      [220, 220],
      [360, 180],
      [300, 390],
    ] as const) {
      const box = computeStickerLayout(sticker, w, h);
      expect(box.visible).toBe(true);
      expect(box.leftPx).toBeGreaterThanOrEqual(10);
      expect(box.topPx).toBeGreaterThanOrEqual(10);
      expect(box.leftPx + box.sizePx).toBeLessThanOrEqual(w - 10);
      expect(box.topPx + box.sizePx).toBeLessThanOrEqual(h - 10);
    }
    expect(computeStickerLayout(sticker, 100, 100).visible).toBe(false);
  });

  it('normalizes out-of-range values and preserves paper on sticker update', () => {
    const norm = normalizeSticker({
      ...createDefaultSticker('cat-nap'),
      scale: 9,
      opacity: 0.01,
      offsetX: -5,
    });
    expect(norm?.scale).toBe(0.48);
    expect(norm?.opacity).toBe(0.15);
    expect(norm?.offsetX).toBe(-0.45);
    expect(normalizeSticker({ ...createDefaultSticker('unknown-id') })).toBeNull();

    const updated = withSticker(
      { version: 1, paper: { pattern: 'grid', intensity: 0.6 } },
      null,
    );
    expect(updated.paper?.pattern).toBe('grid');
    expect(updated.sticker).toBeNull();
  });

  it('supports custom photo asset stickers, frames and context app bindings', () => {
    const photo = createAssetSticker('stk_1234abcd5678', 'polaroid');
    const norm = normalizeSticker(photo);
    expect(norm).toMatchObject({
      source: 'asset',
      assetId: 'stk_1234abcd5678',
      frame: 'polaroid',
      outline: true,
    });
    expect(normalizeSticker({ ...photo, assetId: '../bad/path' })).toBeNull();

    const bound = withContextApps({ version: 1, sticker: photo }, ['Code', 'code', ' Zoom ']);
    expect(bound.contextApps).toEqual(['code', 'zoom']);
    expect(bound.sticker?.assetId).toBe('stk_1234abcd5678');

    const unbound = withContextApps(bound, []);
    expect(unbound.contextApps).toBeUndefined();
  });
});
