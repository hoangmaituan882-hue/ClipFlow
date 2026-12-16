import { describe, expect, it } from 'vitest';
import {
  paperOf,
  paperStyle,
  resolveNoteTypography,
  withPaperPattern,
  withTypographyPatch,
} from './notePaper';
import { paletteOf, PAPER_PRESETS } from './noteTheme';

function luminance(hex: string, tint = 0) {
  const rgb = [1, 3, 5].map((start) => {
    const raw = parseInt(hex.slice(start, start + 2), 16) / 255;
    const value = raw * (1 - Math.abs(tint)) + Math.max(0, tint);
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return rgb[0]! * 0.2126 + rgb[1]! * 0.7152 + rgb[2]! * 0.0722;
}

describe('paper', () => {
  it.each(PAPER_PRESETS)('$name maintains AA even at grid intersections', ({ color, ink }) => {
    const palette = paletteOf(color.toLowerCase());
    expect(palette.ink).toBe(ink);
    const tint = palette.isDark && color !== '#C64A3D' ? 1 : -1;
    const fg = luminance(ink);
    for (const opacity of [0, 1 - (1 - 0.115) ** 2]) {
      const bg = luminance(color, tint * opacity);
      expect((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('falls back to plain for legacy records and clamps imported intensity', () => {
    expect(paperStyle({ color: 'green', font: '' }).backgroundImage).toBe('none');
    expect(paperOf({ version: 1, paper: { pattern: 'grid', intensity: 30 } }).intensity).toBe(1);
    expect(paperOf({ version: 1, paper: { pattern: 'dots', intensity: 0 } }).intensity).toBe(0.15);
  });

  it('inherits global typography unless overridden per note and preserves stickers', () => {
    const inherited = resolveNoteTypography(undefined, 18, 500);
    expect(inherited).toMatchObject({
      fontSize: 18,
      fontWeight: 500,
      hasCustomSize: false,
      hasCustomWeight: false,
    });

    const withSticker = {
      version: 1 as const,
      sticker: {
        source: 'builtin' as const,
        assetId: 'cat-nap',
        anchor: 'br' as const,
        offsetX: 0,
        offsetY: 0,
        scale: 0.28,
        rotation: 0,
        opacity: 1,
        outline: true,
        textHalo: false,
      },
    };
    const patterned = withPaperPattern(withSticker, 'ruled', 0.7);
    expect(patterned.sticker?.assetId).toBe('cat-nap');
    expect(patterned.paper).toEqual({ pattern: 'ruled', intensity: 0.7 });

    const withTypo = withTypographyPatch(patterned, { fontSize: 20, fontWeight: 600 });
    expect(resolveNoteTypography(withTypo, 16, 400)).toMatchObject({
      fontSize: 20,
      fontWeight: 600,
      hasCustomSize: true,
      hasCustomWeight: true,
    });
    expect(withTypo.sticker?.assetId).toBe('cat-nap');
  });
});
