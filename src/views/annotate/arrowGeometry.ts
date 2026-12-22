// 箭头曲线、环形（Loop）几何与绘制：支持拖拽中点实时弯曲、一键环形绕圈、开口 / 空心 / 轮廓贴纸等样式。

import type { Point, Rect } from '@/views/capture/geometry';

import { resolveOutlineColor, type Annotation, type ArrowCurve, type Dash } from './model';

export type ArrowAnnotation = Extract<Annotation, { kind: 'arrow' }>;
type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

interface CubicSeg {
  p0: Point;
  c1: Point;
  c2: Point;
  p1: Point;
}

interface QuadSeg {
  p0: Point;
  c: Point;
  p1: Point;
}

export type ArrowPathGeometry =
  | { kind: 'line'; p0: Point; p1: Point; mid: Point }
  | { kind: 'quad'; seg: QuadSeg; mid: Point }
  | { kind: 'loop'; seg1: CubicSeg; seg2: CubicSeg; mid: Point };

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function evalQuad(s: QuadSeg, t: number): Point {
  const mt = 1 - t;
  return {
    x: mt * mt * s.p0.x + 2 * mt * t * s.c.x + t * t * s.p1.x,
    y: mt * mt * s.p0.y + 2 * mt * t * s.c.y + t * t * s.p1.y,
  };
}

function evalCubic(s: CubicSeg, t: number): Point {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x: mt2 * mt * s.p0.x + 3 * mt2 * t * s.c1.x + 3 * mt * t2 * s.c2.x + t2 * t * s.p1.x,
    y: mt2 * mt * s.p0.y + 3 * mt2 * t * s.c1.y + 3 * mt * t2 * s.c2.y + t2 * t * s.p1.y,
  };
}

function lerpPt(a: Point, b: Point, t: number): Point {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

/** 精确 De Casteljau 裁剪二次贝塞尔到 [t0, t1] 子段 */
function sliceQuad(s: QuadSeg, t0: number, t1: number): QuadSeg {
  const split = (seg: QuadSeg, t: number): [QuadSeg, QuadSeg] => {
    const a = lerpPt(seg.p0, seg.c, t);
    const b = lerpPt(seg.c, seg.p1, t);
    const m = lerpPt(a, b, t);
    return [
      { p0: seg.p0, c: a, p1: m },
      { p0: m, c: b, p1: seg.p1 },
    ];
  };
  let cur = s;
  if (t0 > 0) cur = split(cur, t0)[1];
  if (t1 < 1) {
    const rel = t0 < 1 ? (t1 - t0) / (1 - t0) : 1;
    cur = split(cur, clamp(rel, 0, 1))[0];
  }
  return cur;
}

/** 精确 De Casteljau 裁剪三次贝塞尔到 [t0, t1] 子段 */
function sliceCubic(s: CubicSeg, t0: number, t1: number): CubicSeg {
  const split = (seg: CubicSeg, t: number): [CubicSeg, CubicSeg] => {
    const a = lerpPt(seg.p0, seg.c1, t);
    const b = lerpPt(seg.c1, seg.c2, t);
    const c = lerpPt(seg.c2, seg.p1, t);
    const d = lerpPt(a, b, t);
    const e = lerpPt(b, c, t);
    const m = lerpPt(d, e, t);
    return [
      { p0: seg.p0, c1: a, c2: d, p1: m },
      { p0: m, c1: e, c2: c, p1: seg.p1 },
    ];
  };
  let cur = s;
  if (t0 > 0) cur = split(cur, t0)[1];
  if (t1 < 1) {
    const rel = t0 < 1 ? (t1 - t0) / (1 - t0) : 1;
    cur = split(cur, clamp(rel, 0, 1))[0];
  }
  return cur;
}

function unitVec(dx: number, dy: number, fallback: { ux: number; uy: number }): { ux: number; uy: number } {
  const len = Math.hypot(dx, dy);
  return len > 1e-4 ? { ux: dx / len, uy: dy / len } : fallback;
}

export function isArrowCurved(a: Pick<ArrowAnnotation, 'lineShape' | 'curve'>): boolean {
  if (a.lineShape === 'loop') return true;
  if (!a.curve) return false;
  return Math.abs(a.curve.d) > 0.002 || Math.abs(a.curve.t - 0.5) > 0.005;
}

/** 计算箭头的精确几何描述（直线 / 二次贝塞尔曲线 / 双三次贝塞尔环形）。 */
export function buildArrowGeometry(a: Pick<ArrowAnnotation, 'from' | 'to' | 'lineShape' | 'curve'>): ArrowPathGeometry | null {
  const dx = a.to.x - a.from.x;
  const dy = a.to.y - a.from.y;
  const len = Math.hypot(dx, dy);
  if (len < 1) return null;

  const ux = dx / len;
  const uy = dy / len;
  const nx = -uy;
  const ny = ux;
  const toWorld = (u: number, v: number): Point => ({
    x: a.from.x + ux * u + nx * v,
    y: a.from.y + uy * u + ny * v,
  });

  if (a.lineShape === 'loop') {
    const t = clamp(a.curve?.t ?? 0.46, 0.24, 0.76);
    const side = a.curve ? (a.curve.d >= 0 ? 1 : -1) : -1;
    const h = a.curve
      ? clamp(Math.abs(a.curve.d) * len, len * 0.1, len * 0.6)
      : clamp(len * 0.23, 14, len * 0.28);
    const xc = t * len;
    const arm = 1.3 * h;
    const apex = toWorld(xc, side * h);
    const seg1: CubicSeg = {
      p0: a.from,
      c1: toWorld(0.55 * xc, -side * 1.15 * h),
      c2: toWorld(xc + arm, side * h),
      p1: apex,
    };
    const seg2: CubicSeg = {
      p0: apex,
      c1: toWorld(xc - arm, side * h),
      c2: toWorld(xc + 0.45 * (len - xc), -side * 1.1 * h),
      p1: a.to,
    };
    return { kind: 'loop', seg1, seg2, mid: apex };
  }

  if (a.curve && (Math.abs(a.curve.d) > 0.002 || Math.abs(a.curve.t - 0.5) > 0.005)) {
    const mid = toWorld(a.curve.t * len, a.curve.d * len);
    // 让二次贝塞尔在 t = 0.5 处精确穿过 mid，拖动手柄时 1:1 跟手
    const c: Point = {
      x: 2 * mid.x - (a.from.x + a.to.x) / 2,
      y: 2 * mid.y - (a.from.y + a.to.y) / 2,
    };
    return { kind: 'quad', seg: { p0: a.from, c, p1: a.to }, mid };
  }

  return {
    kind: 'line',
    p0: a.from,
    p1: a.to,
    mid: { x: (a.from.x + a.to.x) / 2, y: (a.from.y + a.to.y) / 2 },
  };
}

/** 箭头中间控制柄的世界坐标（直线在中点、曲线在弯顶点、环形在环顶）。 */
export function arrowMidPoint(a: Pick<ArrowAnnotation, 'from' | 'to' | 'lineShape' | 'curve'>): Point {
  const geom = buildArrowGeometry(a);
  if (geom) return geom.mid;
  return { x: (a.from.x + a.to.x) / 2, y: (a.from.y + a.to.y) / 2 };
}

/** 将用户拖动中间控制柄后的世界坐标反算为弦长相对弯曲参数（直线模式贴近中线时自动吸附回直线）。 */
export function curveFromMidPoint(
  from: Point,
  to: Point,
  mid: Point,
  scale: number,
  isLoop: boolean,
): ArrowCurve | undefined {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len < 2) return undefined;
  const ux = dx / len;
  const uy = dy / len;
  const nx = -uy;
  const ny = ux;
  const along = ((mid.x - from.x) * ux + (mid.y - from.y) * uy) / len;
  const perp = ((mid.x - from.x) * nx + (mid.y - from.y) * ny) / len;

  if (isLoop) {
    const t = clamp(along, 0.24, 0.76);
    const side = perp >= 0 ? 1 : -1;
    const mag = clamp(Math.abs(perp), 0.1, 0.6);
    return { t, d: side * mag };
  }

  if (Math.abs(perp * len) < 7 * scale && Math.abs((along - 0.5) * len) < 20 * scale) {
    return undefined;
  }
  return { t: clamp(along, 0.15, 0.85), d: clamp(perp, -1.2, 1.2) };
}

/** 采样箭头路径折线，用于命中检测、包围盒与渐宽曲线绘制。 */
export function sampleArrowPath(a: Pick<ArrowAnnotation, 'from' | 'to' | 'lineShape' | 'curve'>, steps = 28): Point[] {
  const geom = buildArrowGeometry(a);
  if (!geom) return [a.from, a.to];
  if (geom.kind === 'line') return [geom.p0, geom.p1];
  const pts: Point[] = [];
  if (geom.kind === 'quad') {
    for (let i = 0; i <= steps; i += 1) pts.push(evalQuad(geom.seg, i / steps));
    return pts;
  }
  const half = Math.max(8, Math.round(steps / 2));
  for (let i = 0; i <= half; i += 1) pts.push(evalCubic(geom.seg1, i / half));
  for (let i = 1; i <= half; i += 1) pts.push(evalCubic(geom.seg2, i / half));
  return pts;
}

/** 点到箭头实际路径（直线 / 弯曲 / 环形）的最短距离。 */
export function distToArrow(p: Point, a: ArrowAnnotation): number {
  const pts = sampleArrowPath(a, a.lineShape === 'loop' ? 36 : 24);
  let best = Infinity;
  for (let i = 1; i < pts.length; i += 1) {
    const s = pts[i - 1]!;
    const e = pts[i]!;
    const dx = e.x - s.x;
    const dy = e.y - s.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? clamp(((p.x - s.x) * dx + (p.y - s.y) * dy) / len2, 0, 1) : 0;
    const d = Math.hypot(p.x - (s.x + t * dx), p.y - (s.y + t * dy));
    if (d < best) best = d;
  }
  return best;
}

/** 箭头末端指向箭头尖的单位切线，以及起点反向单位切线（双向箭头用）。 */
export function arrowTangents(geom: ArrowPathGeometry): { end: { ux: number; uy: number }; start: { ux: number; uy: number } } {
  const chord =
    geom.kind === 'line'
      ? unitVec(geom.p1.x - geom.p0.x, geom.p1.y - geom.p0.y, { ux: 1, uy: 0 })
      : geom.kind === 'quad'
        ? unitVec(geom.seg.p1.x - geom.seg.p0.x, geom.seg.p1.y - geom.seg.p0.y, { ux: 1, uy: 0 })
        : unitVec(geom.seg2.p1.x - geom.seg1.p0.x, geom.seg2.p1.y - geom.seg1.p0.y, { ux: 1, uy: 0 });
  if (geom.kind === 'line') {
    return { end: chord, start: { ux: -chord.ux, uy: -chord.uy } };
  }
  if (geom.kind === 'quad') {
    return {
      end: unitVec(geom.seg.p1.x - geom.seg.c.x, geom.seg.p1.y - geom.seg.c.y, chord),
      start: unitVec(geom.seg.p0.x - geom.seg.c.x, geom.seg.p0.y - geom.seg.c.y, { ux: -chord.ux, uy: -chord.uy }),
    };
  }
  const endRef = evalCubic(geom.seg2, 0.9);
  const startRef = evalCubic(geom.seg1, 0.1);
  return {
    end: unitVec(geom.seg2.p1.x - endRef.x, geom.seg2.p1.y - endRef.y, chord),
    start: unitVec(geom.seg1.p0.x - startRef.x, geom.seg1.p0.y - startRef.y, { ux: -chord.ux, uy: -chord.uy }),
  };
}

/** 二分求曲线端点回退距离 trimDist 对应的参数 t（保证曲线端精准接在箭头底边中点）。 */
function findTrimParam(evalAt: (t: number) => Point, anchor: Point, trimDist: number, fromEnd: boolean): number {
  if (trimDist <= 0.5) return fromEnd ? 1 : 0;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 16; i += 1) {
    const mid = (lo + hi) / 2;
    const p = evalAt(mid);
    const d = Math.hypot(p.x - anchor.x, p.y - anchor.y);
    if (fromEnd) {
      if (d > trimDist) lo = mid;
      else hi = mid;
    } else {
      if (d < trimDist) lo = mid;
      else hi = mid;
    }
  }
  return (lo + hi) / 2;
}

function applyDash(ctx: Ctx, dash: Dash | undefined, lineWidth: number) {
  if (dash === 'dashed') ctx.setLineDash([lineWidth * 3, lineWidth * 2]);
  else if (dash === 'dotted') {
    ctx.lineCap = 'round';
    ctx.setLineDash([0.01, lineWidth * 2]);
  } else ctx.setLineDash([]);
}

/** 路径描边：支持直线、弯曲和环形，并可分别在首尾精准裁开箭头头部长度。 */
function traceShaft(ctx: Ctx, geom: ArrowPathGeometry, trimStart: number, trimEnd: number) {
  ctx.beginPath();
  if (geom.kind === 'line') {
    const dx = geom.p1.x - geom.p0.x;
    const dy = geom.p1.y - geom.p0.y;
    const len = Math.hypot(dx, dy);
    if (len < 1) return;
    const t0 = clamp(trimStart / len, 0, 0.45);
    const t1 = clamp(1 - trimEnd / len, 0.55, 1);
    if (t1 <= t0) return;
    ctx.moveTo(geom.p0.x + dx * t0, geom.p0.y + dy * t0);
    ctx.lineTo(geom.p0.x + dx * t1, geom.p0.y + dy * t1);
    return;
  }
  if (geom.kind === 'quad') {
    const t0 = trimStart > 0 ? Math.min(0.45, findTrimParam((t) => evalQuad(geom.seg, t), geom.seg.p0, trimStart, false)) : 0;
    const t1 = trimEnd > 0 ? Math.max(0.55, findTrimParam((t) => evalQuad(geom.seg, t), geom.seg.p1, trimEnd, true)) : 1;
    const sliced = sliceQuad(geom.seg, t0, t1);
    ctx.moveTo(sliced.p0.x, sliced.p0.y);
    ctx.quadraticCurveTo(sliced.c.x, sliced.c.y, sliced.p1.x, sliced.p1.y);
    return;
  }
  const s1 =
    trimStart > 0
      ? sliceCubic(geom.seg1, Math.min(0.45, findTrimParam((t) => evalCubic(geom.seg1, t), geom.seg1.p0, trimStart, false)), 1)
      : geom.seg1;
  const s2 =
    trimEnd > 0
      ? sliceCubic(geom.seg2, 0, Math.max(0.45, findTrimParam((t) => evalCubic(geom.seg2, t), geom.seg2.p1, trimEnd, true)))
      : geom.seg2;
  ctx.moveTo(s1.p0.x, s1.p0.y);
  ctx.bezierCurveTo(s1.c1.x, s1.c1.y, s1.c2.x, s1.c2.y, s1.p1.x, s1.p1.y);
  ctx.bezierCurveTo(s2.c1.x, s2.c1.y, s2.c2.x, s2.c2.y, s2.p1.x, s2.p1.y);
}

/** 实心三角箭头头 */
function traceSolidHead(ctx: Ctx, tip: Point, ux: number, uy: number, len: number, half: number) {
  const bx = tip.x - ux * len;
  const by = tip.y - uy * len;
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(bx - uy * half, by + ux * half);
  ctx.lineTo(bx + uy * half, by - ux * half);
  ctx.closePath();
}

/** 开口 V 形箭头头（参考 Paco / 环形箭头经典手绘翼角） */
function traceOpenHead(ctx: Ctx, tip: Point, ux: number, uy: number, len: number, half: number) {
  const bx = tip.x - ux * len;
  const by = tip.y - uy * len;
  ctx.beginPath();
  ctx.moveTo(bx - uy * half, by + ux * half);
  ctx.lineTo(tip.x, tip.y);
  ctx.lineTo(bx + uy * half, by - ux * half);
}

/** 渐宽尾巴 + 实心箭头（直线与弯曲均支持） */
function traceTaperedArrow(ctx: Ctx, a: ArrowAnnotation, geom: ArrowPathGeometry) {
  const w = a.style === 'thick' ? a.lineWidth * 1.6 : a.lineWidth;
  const dx = a.to.x - a.from.x;
  const dy = a.to.y - a.from.y;
  const chordLen = Math.hypot(dx, dy);
  let headLen = w * 6;
  let headHalf = w * 2;
  if (headLen > chordLen * 0.7) {
    const k = (chordLen * 0.7) / headLen;
    headLen *= k;
    headHalf *= k;
  }

  if (geom.kind === 'line') {
    const ux = dx / chordLen;
    const uy = dy / chordLen;
    const nx = -uy;
    const ny = ux;
    const tail = Math.max(0.5, w * 0.12);
    const bx = a.to.x - ux * headLen;
    const by = a.to.y - uy * headLen;
    const half = w / 2;
    ctx.beginPath();
    ctx.moveTo(a.from.x + nx * tail, a.from.y + ny * tail);
    ctx.lineTo(bx + nx * half, by + ny * half);
    ctx.lineTo(bx + nx * headHalf, by + ny * headHalf);
    ctx.lineTo(a.to.x, a.to.y);
    ctx.lineTo(bx - nx * headHalf, by - ny * headHalf);
    ctx.lineTo(bx - nx * half, by - ny * half);
    ctx.lineTo(a.from.x - nx * tail, a.from.y - ny * tail);
    ctx.closePath();
    return;
  }

  // 弯曲的渐宽箭头：沿二次贝塞尔采样构建平滑外轮廓
  const { end } = arrowTangents(geom);
  const tEnd = geom.kind === 'quad' ? Math.max(0.35, findTrimParam((t) => evalQuad(geom.seg, t), a.to, headLen, true)) : 0.85;
  const steps = 20;
  const left: Point[] = [];
  const right: Point[] = [];
  const tail = Math.max(0.5, w * 0.12);
  const half = w / 2;
  for (let i = 0; i <= steps; i += 1) {
    const u = (i / steps) * tEnd;
    const p = geom.kind === 'quad' ? evalQuad(geom.seg, u) : evalCubic(geom.seg2, u);
    const du = 0.01;
    const pNext = geom.kind === 'quad' ? evalQuad(geom.seg, Math.min(1, u + du)) : evalCubic(geom.seg2, Math.min(1, u + du));
    const pPrev = geom.kind === 'quad' ? evalQuad(geom.seg, Math.max(0, u - du)) : evalCubic(geom.seg2, Math.max(0, u - du));
    const tan = unitVec(pNext.x - pPrev.x, pNext.y - pPrev.y, end);
    const nx = -tan.uy;
    const ny = tan.ux;
    const r = tail + (half - tail) * (i / steps);
    left.push({ x: p.x + nx * r, y: p.y + ny * r });
    right.push({ x: p.x - nx * r, y: p.y - ny * r });
  }
  const bx = a.to.x - end.ux * headLen;
  const by = a.to.y - end.uy * headLen;
  const enx = -end.uy;
  const eny = end.ux;
  ctx.beginPath();
  ctx.moveTo(left[0]!.x, left[0]!.y);
  for (let i = 1; i < left.length; i += 1) ctx.lineTo(left[i]!.x, left[i]!.y);
  ctx.lineTo(bx + enx * headHalf, by + eny * headHalf);
  ctx.lineTo(a.to.x, a.to.y);
  ctx.lineTo(bx - enx * headHalf, by - eny * headHalf);
  for (let i = right.length - 1; i >= 0; i -= 1) ctx.lineTo(right[i]!.x, right[i]!.y);
  ctx.closePath();
}

/** 统一绘制所有样式、弯曲与环形箭头。 */
export function drawArrowAnnotation(ctx: Ctx, a: ArrowAnnotation): void {
  const geom = buildArrowGeometry(a);
  if (!geom) return;
  const len = Math.hypot(a.to.x - a.from.x, a.to.y - a.from.y);
  const { end, start } = arrowTangents(geom);
  const w = a.lineWidth;
  const outlineCol = resolveOutlineColor(a.color);
  const hasDash = Boolean(a.dash && a.dash !== 'solid');

  // 1) 轮廓贴纸粗箭头（视频左下角样式：圆润粗线 + 白色宽外轮廓 + 柔和投影，直/曲/环全支持）
  if (a.style === 'sticker') {
    const bodyW = Math.max(w * 2.1, 8);
    const outlineW = Math.max(3, bodyW * 0.34);
    let headLen = Math.max(bodyW * 1.9, 14);
    let headHalf = Math.max(bodyW * 1.25, 10);
    if (headLen > len * 0.55) {
      const k = (len * 0.55) / headLen;
      headLen *= k;
      headHalf *= k;
    }
    const trimEnd = headLen * 0.72;

    // 外层白色轮廓 + 柔和悬浮投影
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.22)';
    ctx.shadowBlur = Math.max(4, bodyW * 0.85);
    ctx.shadowOffsetY = Math.max(1, bodyW * 0.18);
    ctx.strokeStyle = outlineCol;
    ctx.fillStyle = outlineCol;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = bodyW + outlineW * 2;
    traceShaft(ctx, geom, 0, trimEnd);
    ctx.stroke();
    traceSolidHead(ctx, a.to, end.ux, end.uy, headLen, headHalf);
    ctx.lineWidth = outlineW * 2.15;
    ctx.stroke();
    ctx.fill();
    ctx.restore();

    // 内层主体填充色
    ctx.save();
    ctx.strokeStyle = a.color;
    ctx.fillStyle = a.color;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = bodyW;
    traceShaft(ctx, geom, 0, trimEnd);
    ctx.stroke();
    traceSolidHead(ctx, a.to, end.ux, end.uy, headLen, headHalf);
    ctx.lineWidth = Math.max(1.5, bodyW * 0.28);
    ctx.stroke();
    ctx.fill();
    ctx.restore();
    return;
  }

  // 2) 经典渐宽实心箭头（thin / thick）：非环形且实线时走渐宽多边形
  if ((a.style === 'thin' || a.style === 'thick') && a.lineShape !== 'loop' && !hasDash) {
    traceTaperedArrow(ctx, a, geom);
    ctx.lineJoin = 'round';
    if (a.outline) {
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.2)';
      ctx.shadowBlur = Math.max(3, w * 0.8);
      ctx.shadowOffsetY = Math.max(1, w * 0.2);
      ctx.lineWidth = Math.max(3, w * 1.15);
      ctx.strokeStyle = outlineCol;
      ctx.stroke();
      ctx.restore();
    }
    ctx.fillStyle = a.color;
    ctx.fill();
    ctx.lineWidth = Math.max(1, (a.style === 'thick' ? w * 1.6 : w) * 0.15);
    ctx.strokeStyle = a.color;
    ctx.stroke();
    return;
  }

  // 3) 通用线型路径：open（开口V翼）、hollow（空心三角）、line、double、以及环形 / 虚线的 thin & thick
  const strokeW = a.style === 'thick' ? w * 1.45 : w;
  const headEnd = a.style !== 'line';
  const headStart = a.style === 'double';
  const isOpen = a.style === 'open';
  const isHollow = a.style === 'hollow';
  let headLen = isOpen ? Math.max(strokeW * 4.2, 13) : isHollow ? Math.max(strokeW * 4.6, 14) : Math.max(strokeW * 3.8, 10);
  let headHalf = isOpen ? Math.max(strokeW * 2.8, 9) : isHollow ? Math.max(strokeW * 2.5, 8) : Math.max(strokeW * 1.9, 5);
  const headCount = (headEnd ? 1 : 0) + (headStart ? 1 : 0);
  if (headCount > 0 && headLen * headCount > len * 0.72) {
    const k = (len * 0.72) / (headLen * headCount);
    headLen *= k;
    headHalf *= k;
  }
  const trimEnd = !headEnd ? 0 : isOpen ? 0 : isHollow ? headLen * 0.96 : headLen * 0.78;
  const trimStart = !headStart ? 0 : headLen * 0.78;

  const paintPass = (isHalo: boolean) => {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const lw = isHalo ? strokeW + Math.max(3, strokeW * 0.95) : strokeW;
    ctx.lineWidth = lw;
    ctx.strokeStyle = isHalo ? outlineCol : a.color;
    ctx.fillStyle = isHalo ? outlineCol : a.color;
    if (isHalo) {
      ctx.shadowColor = 'rgba(0,0,0,0.22)';
      ctx.shadowBlur = Math.max(3, strokeW * 0.9);
      ctx.shadowOffsetY = Math.max(1, strokeW * 0.2);
    }

    applyDash(ctx, a.dash, strokeW);
    traceShaft(ctx, geom, trimStart, trimEnd);
    ctx.stroke();
    ctx.setLineDash([]);

    if (headEnd) {
      if (isOpen) {
        traceOpenHead(ctx, a.to, end.ux, end.uy, headLen, headHalf);
        ctx.stroke();
      } else if (isHollow) {
        traceSolidHead(ctx, a.to, end.ux, end.uy, headLen, headHalf);
        ctx.stroke();
      } else {
        traceSolidHead(ctx, a.to, end.ux, end.uy, headLen, headHalf);
        if (isHalo) {
          ctx.lineWidth = Math.max(3, strokeW * 0.95);
          ctx.stroke();
        }
        ctx.fill();
      }
    }
    if (headStart) {
      traceSolidHead(ctx, a.from, start.ux, start.uy, headLen, headHalf);
      if (isHalo) {
        ctx.lineWidth = Math.max(3, strokeW * 0.95);
        ctx.stroke();
      }
      ctx.fill();
    }
    ctx.restore();
  };

  if (a.outline) paintPass(true);
  paintPass(false);
}

/** 精确包围盒（覆盖整条弯曲 / 环形路径 + 箭头翼宽 + 轮廓与阴影余量）。 */
export function arrowBounds(a: ArrowAnnotation): Rect {
  const pts = sampleArrowPath(a, a.lineShape === 'loop' ? 36 : 20);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const headSpread =
    a.style === 'sticker'
      ? Math.max(a.lineWidth * 5.2, 22)
      : a.style === 'thick'
        ? Math.max(a.lineWidth * 4.2, 16)
        : Math.max(a.lineWidth * 3.8, 16);
  const extra = headSpread + (a.outline || a.style === 'sticker' ? Math.max(8, a.lineWidth * 2) : 4);
  return {
    x: minX - extra,
    y: minY - extra,
    width: Math.max(1, maxX - minX) + extra * 2,
    height: Math.max(1, maxY - minY) + extra * 2,
  };
}
