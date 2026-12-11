import { describe, expect, it } from 'vitest';

import {
  formatCompactPreview,
  parseInlineTodoSegments,
  parseTodoStats,
  toggleTodoLine,
} from './noteMarkdown';
import {
  computePretextWrappedLayout,
  computeSmartFloatWidthPct,
  syncCanvasTextAvoidance,
} from './notePretextWrap';
import { buildSketchyStrikePaths, hashStrikeSeed } from './noteSketchStrike';

describe('notePretextWrap & sketchy strikethrough helpers', () => {
  it('computes wider adaptive float percentage when note text is short', () => {
    const shortPct = computeSmartFloatWidthPct('买咖啡', '400 17px sans-serif', 310);
    const densePct = computeSmartFloatWidthPct(
      '这是一段非常长而且写得很满的便签正文，右侧基本没有多余留白需要适当收缩图片占比',
      '400 17px sans-serif',
      310,
    );
    expect(shortPct).toBeGreaterThanOrEqual(50);
    expect(shortPct).toBeLessThanOrEqual(56);
    expect(densePct).toBeLessThan(shortPct);
    expect(densePct).toBeGreaterThanOrEqual(38);
  });

  it('wraps lines around a right-floated obstacle and expands back to full width below it', () => {
    const text =
      '这是第一段用来测试围绕右侧浮动图片进行自动折行排版的中文与 English 混排长段落，它应当在图片高度范围内收窄行宽，超过图片底部后再自动铺满整行。';
    const layout = computePretextWrappedLayout(text, '400 16px sans-serif', 24, 300, {
      side: 'right',
      top: 0,
      width: 130,
      height: 50,
      gap: 12,
    });
    expect(layout.lines.length).toBeGreaterThanOrEqual(4);
    expect(layout.lines[0]!.wrappedAround).toBe(true);
    expect(layout.lines[0]!.maxWidth).toBeLessThan(200);
    // Below y=50 (line index >= 3 -> y >= 72), lines return to full container width
    const below = layout.lines.find((l) => l.y >= 60);
    expect(below).toBeDefined();
    expect(below!.wrappedAround).toBe(false);
    expect(below!.maxWidth).toBe(300);
  });

  it('offsets x coordinate when wrapping around a left-floated obstacle', () => {
    const layout = computePretextWrappedLayout('左边放图右边写字自适应环绕测试文本', '400 16px sans-serif', 24, 300, {
      side: 'left',
      top: 0,
      width: 120,
      height: 48,
      gap: 12,
    });
    expect(layout.lines[0]!.x).toBe(132);
    expect(layout.lines[0]!.wrappedAround).toBe(true);
  });

  it('parts lines vertically when a centered free-canvas block sits between two lines', () => {
    const layout = computePretextWrappedLayout('123\n456', '400 16px sans-serif', 24, 300, {
      side: 'free',
      left: 30,
      top: 24,
      width: 240,
      height: 44,
      gap: 12,
      gapY: 6,
    });
    expect(layout.lines).toHaveLength(2);
    expect(layout.lines[0]!.text).toBe('123');
    expect(layout.lines[0]!.y).toBe(0);
    // Second line should smoothly jump below obstacle bottom (24 + 44 + 6 = 74)
    expect(layout.lines[1]!.text).toBe('456');
    expect(layout.lines[1]!.y).toBeGreaterThanOrEqual(74);
  });

  it('generates deterministic two-stroke sketchy SVG strikethrough paths', () => {
    const s1 = hashStrikeSeed('买咖啡');
    const s2 = hashStrikeSeed('买咖啡');
    const s3 = hashStrikeSeed('写周报');
    expect(s1).toBe(s2);
    expect(s1).not.toBe(s3);

    const strokes = buildSketchyStrikePaths(22, 4, 110, 24, s1, 0);
    expect(strokes).toHaveLength(2);
    expect(strokes[0]!.d.startsWith('M ')).toBe(true);
    expect(strokes[1]!.d.startsWith('M ')).toBe(true);
    expect(strokes[0]!.strokeWidth).toBeGreaterThan(strokes[1]!.strokeWidth);
    expect(strokes[1]!.delayMs).toBeGreaterThan(strokes[0]!.delayMs);
  });

  it('parses, counts, previews, and toggles inline todos placed behind text', () => {
    const body = '今天开会 [ ] 准备PPT [x] 订会议室\n- [ ] 买咖啡';
    const segs = parseInlineTodoSegments('今天开会 [ ] 准备PPT [x] 订会议室');
    expect(segs).toHaveLength(3);
    expect(segs[0]).toEqual({ kind: 'text', text: '今天开会' });
    expect(segs[1]).toMatchObject({ kind: 'todo', done: false, text: '准备PPT', inlineIndex: 0 });
    expect(segs[2]).toMatchObject({ kind: 'todo', done: true, text: '订会议室', inlineIndex: 1 });

    expect(parseTodoStats(body)).toEqual({ total: 3, done: 1 });
    const toggled = toggleTodoLine(body, 0, 0);
    expect(toggled).toBe('今天开会 [x] 准备PPT [x] 订会议室\n- [ ] 买咖啡');
    expect(parseTodoStats(toggled)).toEqual({ total: 3, done: 2 });
    expect(formatCompactPreview(toggled)).toContain('今天开会 ☑ 准备PPT ☑ 订会议室');
  });

  it('pushes todo lines below wide stickers instead of clipping them into a tiny right sliver', () => {
    const makeLine = (classes: string[], h = 24) => {
      const set = new Set(classes);
      return {
        dataset: {} as Record<string, string>,
        offsetHeight: h,
        style: { marginTop: '', paddingLeft: '', paddingRight: '' },
        classList: { contains: (c: string) => set.has(c) },
      };
    };
    const todoLine = makeLine(['hmn-rt-line', 'hmn-rt-todo'], 24);
    const secondLine = makeLine(['hmn-rt-line'], 24);
    const mockEditor = {
      clientWidth: 300,
      querySelectorAll: () => [todoLine, secondLine],
    } as unknown as HTMLElement;

    // Obstacle leaves only 50px on the right (238..300 minus 12px gap) — below 78px todo minCorridor
    syncCanvasTextAvoidance(mockEditor, [
      { id: 'photo-deck', left: 0, top: 0, width: 238, height: 110, gapX: 12, gapY: 8 },
    ]);
    expect(todoLine.style.paddingLeft).toBe('');
    expect(todoLine.style.marginTop).toBe('118px');
    expect(secondLine.style.marginTop).toBe('');

    // Re-running on consecutive drag frame stays deterministic without resetting styles first
    syncCanvasTextAvoidance(mockEditor, [
      { id: 'photo-deck', left: 150, top: 0, width: 150, height: 110, gapX: 12, gapY: 8 },
    ]);
    expect(todoLine.style.marginTop).toBe('');
    expect(todoLine.style.paddingRight).toBe('162px');
  });

  it('keeps top line above a left-placed sticker while wrapping lines below it to the right', () => {
    const makeLine = (classes: string[], h = 27) => {
      const set = new Set(classes);
      return {
        dataset: {} as Record<string, string>,
        offsetHeight: h,
        style: { marginTop: '', paddingLeft: '', paddingRight: '' },
        classList: { contains: (c: string) => set.has(c) },
      };
    };
    const topLine = makeLine(['hmn-rt-line'], 27); // e.g. "王" at y=0..27
    const todoLine = makeLine(['hmn-rt-line', 'hmn-rt-todo'], 27); // e.g. "☐ 123123 发大" at y=27..54
    const mockEditor = {
      clientWidth: 320,
      querySelectorAll: () => [topLine, todoLine],
    } as unknown as HTMLElement;

    // Sticker tucked directly below "王" at top=22px (below 65% baseline of line 0)
    syncCanvasTextAvoidance(mockEditor, [
      { id: 'photo-deck', left: 0, top: 22, width: 148, height: 100, gapX: 12, gapY: 8 },
    ]);
    expect(topLine.style.paddingLeft).toBe('');
    expect(topLine.style.paddingRight).toBe('');
    expect(topLine.style.marginTop).toBe('');
    expect(todoLine.style.paddingLeft).toBe('160px');
    expect(todoLine.style.marginTop).toBe('');
  });
});
