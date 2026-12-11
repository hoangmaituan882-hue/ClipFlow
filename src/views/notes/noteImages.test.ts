import { describe, expect, it } from 'vitest';

import {
  composeNoteBodyWithImages,
  extractNoteImages,
  isSupportedImagePath,
  splitNoteBodyAndImages,
} from './noteImages';

describe('noteImages markdown roundtrip', () => {
  it('splits and recomposes text + images with placement and custom size', () => {
    const body = composeNoteBodyWithImages(
      '买咖啡\n- [ ] 拿铁 @15min',
      [
        { relPath: 'notes/2026/12/a.png', alt: 'coffee', heightPx: 176, widthPct: 80 },
        { relPath: 'notes/2026/12/b.jpg', alt: '' },
      ],
      'top',
    );
    const { textBody, images, placement } = splitNoteBodyAndImages(body);
    expect(placement).toBe('top');
    expect(textBody).toBe('买咖啡\n- [ ] 拿铁 @15min');
    expect(images).toEqual([
      { relPath: 'notes/2026/12/a.png', alt: 'coffee', heightPx: 176, widthPct: 80 },
      { relPath: 'notes/2026/12/b.jpg', alt: '', heightPx: undefined, widthPct: undefined },
    ]);
  });

  it('handles pure photo notes with empty text', () => {
    const body = composeNoteBodyWithImages('', [
      { relPath: 'notes/2026/12/only.webp', alt: '' },
    ]);
    const { textBody, images, placement } = splitNoteBodyAndImages(body);
    expect(textBody).toBe('');
    expect(placement).toBe('bottom');
    expect(images).toHaveLength(1);
    expect(extractNoteImages(body)[0]?.relPath).toBe('notes/2026/12/only.webp');
  });

  it('supports right and left float placements with narrow adaptive widths', () => {
    const body = composeNoteBodyWithImages(
      '买咖啡\n下午三点同步设计稿',
      [{ relPath: 'notes/2026/12/float.png', alt: 'shot', heightPx: 120, widthPct: 38 }],
      'right',
    );
    expect(body).toContain('p=right');
    const parsed = splitNoteBodyAndImages(body);
    expect(parsed.placement).toBe('right');
    expect(parsed.textBody).toBe('买咖啡\n下午三点同步设计稿');
    expect(parsed.images[0]).toEqual({
      relPath: 'notes/2026/12/float.png',
      alt: 'shot',
      heightPx: 120,
      widthPct: 38,
    });

    const leftBody = composeNoteBodyWithImages('左侧环绕', parsed.images, 'left');
    expect(splitNoteBodyAndImages(leftBody).placement).toBe('left');
  });

  it('roundtrips free-canvas (xPct, yPx, widthPct) image placement', () => {
    const body = composeNoteBodyWithImages(
      '123\n123',
      [{ relPath: 'notes/2026/12/free.png', alt: '', heightPx: 112, widthPct: 42, xPct: 54, yPx: 18 }],
      'free',
    );
    expect(body).toContain('p=free|x=54|y=18');
    const parsed = splitNoteBodyAndImages(body);
    expect(parsed.placement).toBe('free');
    expect(parsed.textBody).toBe('123\n123');
    expect(parsed.images[0]).toEqual({
      relPath: 'notes/2026/12/free.png',
      alt: '',
      heightPx: 112,
      widthPct: 42,
      xPct: 54,
      yPx: 18,
    });
  });

  it('rejects path traversal and filters valid image extensions', () => {
    const evil = 'hello\n![](clipflow-note://../secret.png)';
    expect(splitNoteBodyAndImages(evil).images).toHaveLength(0);
    expect(isSupportedImagePath('E:\\pic\\shot.PNG')).toBe(true);
    expect(isSupportedImagePath('E:\\doc\\readme.md')).toBe(false);
  });
});
