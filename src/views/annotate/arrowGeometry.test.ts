import { describe, expect, it } from 'vitest';

import {
  arrowBounds,
  arrowMidPoint,
  arrowTangents,
  buildArrowGeometry,
  curveFromMidPoint,
  distToArrow,
  sampleArrowPath,
  type ArrowAnnotation,
} from './arrowGeometry';
import { AnnotationEngine } from './engine';
import { defaultToolOptions, resolveOutlineColor } from './model';

function makeArrow(patch: Partial<ArrowAnnotation> = {}): ArrowAnnotation {
  return {
    kind: 'arrow',
    id: 'a1',
    from: { x: 100, y: 100 },
    to: { x: 300, y: 100 },
    color: '#007AFF',
    lineWidth: 4,
    style: 'open',
    ...patch,
  };
}

describe('arrowGeometry', () => {
  it('keeps straight arrow midpoint centered and snaps small drags back to straight', () => {
    const a = makeArrow();
    expect(arrowMidPoint(a)).toEqual({ x: 200, y: 100 });
    expect(buildArrowGeometry(a)?.kind).toBe('line');
    // 贴近直线中点时自动吸附为直线（curve = undefined）
    expect(curveFromMidPoint(a.from, a.to, { x: 202, y: 103 }, 1, false)).toBeUndefined();
  });

  it('tracks curved midpoint handle 1:1 on the quadratic bezier', () => {
    const from = { x: 100, y: 100 };
    const to = { x: 300, y: 100 };
    const dragged = { x: 210, y: 160 };
    const curve = curveFromMidPoint(from, to, dragged, 1, false);
    expect(curve).toBeDefined();
    const arrow = makeArrow({ curve });
    const mid = arrowMidPoint(arrow);
    expect(mid.x).toBeCloseTo(dragged.x, 3);
    expect(mid.y).toBeCloseTo(dragged.y, 3);
    // 命中检测应命中弯曲曲线本身，而不是远离曲线的原弦中点
    expect(distToArrow(dragged, arrow)).toBeLessThan(1.5);
    expect(distToArrow({ x: 200, y: 100 }, arrow)).toBeGreaterThan(40);
  });

  it('builds a smooth self-crossing loop arrow with apex handle and accurate bounds', () => {
    const loop = makeArrow({ lineShape: 'loop' });
    const geom = buildArrowGeometry(loop);
    expect(geom?.kind).toBe('loop');
    if (geom?.kind !== 'loop') return;
    // 两段三次贝塞尔在环顶精确相连且切线共线（G2 连续）
    expect(geom.seg1.p1).toEqual(geom.seg2.p0);
    expect(geom.seg1.p1.x - geom.seg1.c2.x).toBeCloseTo(geom.seg2.c1.x - geom.seg2.p0.x, 4);
    expect(geom.seg1.p1.y - geom.seg1.c2.y).toBeCloseTo(geom.seg2.c1.y - geom.seg2.p0.y, 4);
    // 环顶手柄与曲线紧贴
    const apex = arrowMidPoint(loop);
    expect(distToArrow(apex, loop)).toBeLessThan(1.5);
    // 包围盒必须覆盖环顶（显著超出直线 y=100 范围）
    const b = arrowBounds(loop);
    expect(b.y).toBeLessThan(apex.y);
    expect(b.y + b.height).toBeGreaterThan(100);
    // 末端切线为单位向量
    const { end } = arrowTangents(geom);
    expect(Math.hypot(end.ux, end.uy)).toBeCloseTo(1, 5);
  });

  it('flips loop side smoothly when dragging apex across the chord', () => {
    const from = { x: 100, y: 200 };
    const to = { x: 300, y: 200 };
    const above = curveFromMidPoint(from, to, { x: 190, y: 140 }, 1, true);
    const below = curveFromMidPoint(from, to, { x: 190, y: 260 }, 1, true);
    expect(above).toBeDefined();
    expect(below).toBeDefined();
    expect(Math.sign(above!.d)).toBe(-Math.sign(below!.d));
    const pts = sampleArrowPath(makeArrow({ from, to, lineShape: 'loop', curve: below }));
    expect(Math.max(...pts.map((p) => p.y))).toBeGreaterThan(250);
  });

  it('picks crisp white outline for colors and dark outline for near-white fills', () => {
    expect(resolveOutlineColor('#007AFF')).toBe('#FFFFFF');
    expect(resolveOutlineColor('#34C759')).toBe('#FFFFFF');
    expect(resolveOutlineColor('#FF3B30')).toBe('#FFFFFF');
    expect(resolveOutlineColor('#000000')).toBe('#FFFFFF');
    expect(resolveOutlineColor('#FFFFFF')).toBe('#1C1C1E');
    expect(resolveOutlineColor('#FF3B30', '#111111')).toBe('#111111');
  });

  it('supports editor engine arrow bend, loop toggle, flip, duplicate, nudge, and undo/redo', () => {
    const eng = new AnnotationEngine();
    eng.autoSelectOnEnd = true;
    const opts = defaultToolOptions();

    eng.begin('arrow', { x: 40, y: 80 }, opts);
    eng.update({ x: 240, y: 80 }, false);
    eng.end();

    expect(eng.annotations).toHaveLength(1);
    expect(eng.selected).toBe(eng.annotations[0]!.id);
    expect(eng.hasEdits).toBe(true);

    // 拖拽中点手柄弯曲箭头
    const mid = arrowMidPoint(eng.annotations[0] as ArrowAnnotation);
    expect(eng.hitHandle(mid, 10)).toBe('mid');
    eng.beginTransform(mid, 'mid');
    expect(eng.activeHandle).toBe('mid');
    eng.updateTransform({ x: 140, y: 150 }, false);
    eng.endTransform();
    expect(eng.activeHandle).toBeNull();
    expect((eng.selectedAnnotation as ArrowAnnotation).curve?.d).toBeGreaterThan(0.2);

    // 反转方向并重置弯曲
    expect(eng.flipSelectedArrow()).toBe(true);
    expect((eng.selectedAnnotation as ArrowAnnotation).from).toEqual({ x: 240, y: 80 });
    expect(eng.resetSelectedArrowCurve()).toBe(true);
    expect((eng.selectedAnnotation as ArrowAnnotation).curve).toBeUndefined();

    // 一键切换为环形箭头
    eng.applyOptions({ ...opts, arrow: { ...opts.arrow, lineShape: 'loop' } });
    expect((eng.selectedAnnotation as ArrowAnnotation).lineShape).toBe('loop');

    // 复制、方向键微调、撤销与重做
    expect(eng.duplicateSelected()).toBe(true);
    expect(eng.annotations).toHaveLength(2);
    const beforeX = (eng.selectedAnnotation as ArrowAnnotation).from.x;
    expect(eng.nudgeSelected(10, -5)).toBe(true);
    expect((eng.selectedAnnotation as ArrowAnnotation).from.x).toBe(beforeX + 10);
    expect(eng.canUndo).toBe(true);
    eng.undo();
    expect((eng.selectedAnnotation as ArrowAnnotation).from.x).toBe(beforeX);
    expect(eng.canRedo).toBe(true);
    eng.redo();
    expect((eng.selectedAnnotation as ArrowAnnotation).from.x).toBe(beforeX + 10);
  });

  it('updates live text draft outline style without committing or losing text', () => {
    const eng = new AnnotationEngine();
    eng.autoSelectOnEnd = true;
    const opts = defaultToolOptions();

    eng.startText({ x: 120, y: 120 }, opts);
    eng.updateText('Paco');
    eng.updateTextStyle({ ...opts.text, style: 'outline', outlineColor: '#1C1C1E', bold: true, fontSize: 28 });
    expect(eng.text?.style).toBe('outline');
    expect(eng.text?.outlineColor).toBe('#1C1C1E');
    expect(eng.text?.content).toBe('Paco');

    expect(eng.commitText()).toBe(true);
    expect(eng.annotations).toHaveLength(1);
    const committed = eng.annotations[0]!;
    expect(committed.kind).toBe('text');
    if (committed.kind === 'text') {
      expect(committed.style).toBe('outline');
      expect(committed.outlineColor).toBe('#1C1C1E');
      expect(committed.fontSize).toBe(28);
    }
  });
});
