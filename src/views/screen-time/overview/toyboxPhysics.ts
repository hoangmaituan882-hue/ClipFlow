// 轻量零依赖 2D 圆角方块刚体物理求解器（专用于屏幕时间底部「全宽沉浸应用积木池」）：
// - OBB 2D SAT + 2 点接触裁剪流形，支持真实平面稳定堆叠、离轴旋转扭矩、墙壁与分期分桶边界碰撞
// - 鼠标弹簧牵引抓取 + 释放速度抛掷 + 静止 ~450ms 自动休眠（待机 0% CPU）
// - 纯数学模块，不依赖 DOM，便于 Vitest 单元测试验证稳定性与边界条件

export type ToyboxMode = 'free' | 'buckets';

export interface ToyboxBodySpec {
  id: string;
  size: number;
  /** 分期槽位索引 0..3（深度 / 工作 / 浏览 / 娱乐） */
  bucket: number;
}

export interface ToyboxBody {
  id: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  angle: number;
  omega: number;
  size: number;
  half: number;
  mass: number;
  invMass: number;
  invInertia: number;
  bucket: number;
}

interface Vec2 {
  x: number;
  y: number;
}

interface ContactPoint {
  x: number;
  y: number;
  penetration: number;
}

interface Manifold {
  nx: number;
  ny: number;
  contacts: ContactPoint[];
}

const GRAVITY = 940; // px/s^2，更舒展的滞空弧线，起落从容不急促
const RESTITUTION = 0.28;
const RESTITUTION_VEL_THRESHOLD = 62;
const FRICTION = 0.42;
const LINEAR_DAMPING = 0.996;
const ANGULAR_DAMPING = 0.978;
const POS_CORRECTION_SLOP = 0.35;
const POS_CORRECTION_PERCENT = 0.38;
const MAX_SPEED = 1650;
const MAX_OMEGA = 12;
const DIVIDER_HALF_W = 4;

/** 确定性伪随机（避免切图闪烁，同时保留自然微倾角与错落落点）。 */
function hash01(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10_000) / 10_000;
}

/**
 * 按时长平方根映射积木边长，并根据画布面积自适应防挤爆，
 * 保证顶部留出充足抛掷空域（类似 Pond 官网的松弛感）。
 */
export function computeToyboxSizes(
  durationsMs: readonly number[],
  width: number,
  height: number,
): number[] {
  const n = durationsMs.length;
  if (n === 0) return [];
  const maxDur = Math.max(1, ...durationsMs);
  const rawMin = 36;
  const rawMax = 64;

  const raw = durationsMs.map((d) => {
    const ratio = Math.max(0, Math.min(1, d / maxDur));
    return rawMin + Math.sqrt(ratio) * (rawMax - rawMin);
  });

  // 控制全部积木总面积不超过舒展底区比例，让上方留出开阔滞空空间
  const totalArea = raw.reduce((acc, s) => acc + s * s, 0);
  const targetArea = Math.max(4000, width * Math.min(height, 250) * 0.42);
  const scale = totalArea > targetArea ? Math.sqrt(targetArea / totalArea) : 1;

  return raw.map((s) => Math.round(Math.max(28, Math.min(64, s * scale))));
}

/** 根据模式与画布宽度计算某个刚体的左右物理边界。 */
function boundsForBody(
  body: ToyboxBody,
  width: number,
  mode: ToyboxMode,
): { minX: number; maxX: number } {
  if (mode === 'buckets') {
    const colW = width / 4;
    const b = Math.max(0, Math.min(3, body.bucket));
    const left = b * colW + (b === 0 ? 6 : DIVIDER_HALF_W);
    const right = (b + 1) * colW - (b === 3 ? 6 : DIVIDER_HALF_W);
    return { minX: left, maxX: Math.max(left + body.size + 2, right) };
  }
  return { minX: 6, maxX: Math.max(body.size + 8, width - 6) };
}

/** 获取正方形刚体的 4 个世界坐标顶点（顺时针）。 */
function getCorners(b: ToyboxBody): [Vec2, Vec2, Vec2, Vec2] {
  const c = Math.cos(b.angle);
  const s = Math.sin(b.angle);
  const h = b.half;
  const hx = c * h;
  const hy = s * h;
  const vx = -s * h;
  const vy = c * h;
  return [
    { x: b.x - hx - vx, y: b.y - hy - vy },
    { x: b.x + hx - vx, y: b.y + hy - vy },
    { x: b.x + hx + vx, y: b.y + hy + vy },
    { x: b.x - hx + vx, y: b.y - hy + vy },
  ];
}

/** Sutherland-Hodgman 单条半平面裁剪（用于 OBB-OBB 双接触点计算）。 */
function clipSegment(p1: Vec2, p2: Vec2, nx: number, ny: number, offset: number): Vec2[] {
  const out: Vec2[] = [];
  const d1 = p1.x * nx + p1.y * ny - offset;
  const d2 = p2.x * nx + p2.y * ny - offset;
  if (d1 <= 0) out.push(p1);
  if (d2 <= 0) out.push(p2);
  if (d1 * d2 < 0) {
    const t = d1 / (d1 - d2);
    out.push({ x: p1.x + (p2.x - p1.x) * t, y: p1.y + (p2.y - p1.y) * t });
  }
  return out;
}

/** 2D OBB-OBB SAT 碰撞检测 + 1~2 点稳定接触流形（法线指向 A → B）。 */
function collideOBB(a: ToyboxBody, b: ToyboxBody): Manifold | null {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  // 粗筛：外接圆相离直接跳过
  const maxDist = (a.half + b.half) * 1.4143;
  if (dx * dx + dy * dy >= maxDist * maxDist) return null;

  const ca = Math.cos(a.angle);
  const sa = Math.sin(a.angle);
  const cb = Math.cos(b.angle);
  const sb = Math.sin(b.angle);

  // 4 个分离轴（A 的 2 条法线，B 的 2 条法线）
  const axes: [number, number, boolean][] = [
    [ca, sa, true],
    [-sa, ca, true],
    [cb, sb, false],
    [-sb, cb, false],
  ];

  let minOverlap = Infinity;
  let bestNx = 0;
  let bestNy = 0;
  let refIsA = true;

  for (const [ax, ay, isA] of axes) {
    const projA = a.half * (Math.abs(ax * ca + ay * sa) + Math.abs(ax * -sa + ay * ca));
    const projB = b.half * (Math.abs(ax * cb + ay * sb) + Math.abs(ax * -sb + ay * cb));
    const dist = Math.abs(dx * ax + dy * ay);
    const overlap = projA + projB - dist;
    if (overlap <= 0) return null;
    if (overlap < minOverlap) {
      minOverlap = overlap;
      const sign = dx * ax + dy * ay < 0 ? -1 : 1;
      bestNx = ax * sign;
      bestNy = ay * sign;
      refIsA = isA;
    }
  }

  // 构建参考面与入射面（参考体指向外部的法线为 refN）
  const ref = refIsA ? a : b;
  const inc = refIsA ? b : a;
  const refNx = refIsA ? bestNx : -bestNx;
  const refNy = refIsA ? bestNy : -bestNy;

  // 参考面切向量（顺时针 90°）与端面中心
  const tx = -refNy;
  const ty = refNx;
  const refFaceOffset = ref.x * refNx + ref.y * refNy + ref.half;
  const refCenterT = ref.x * tx + ref.y * ty;

  // 在入射体上找到法线最逆向于 refN 的那条边
  const incCorners = getCorners(inc);
  let bestEdgeIdx = 0;
  let minDot = Infinity;
  for (let i = 0; i < 4; i += 1) {
    const p1 = incCorners[i]!;
    const p2 = incCorners[(i + 1) % 4]!;
    // 顺时针顶点的外法线为 (ey, -ex)
    const ex = p2.x - p1.x;
    const ey = p2.y - p1.y;
    const len = Math.hypot(ex, ey) || 1;
    const enx = ey / len;
    const eny = -ex / len;
    const dot = enx * refNx + eny * refNy;
    if (dot < minDot) {
      minDot = dot;
      bestEdgeIdx = i;
    }
  }

  const e1 = incCorners[bestEdgeIdx]!;
  const e2 = incCorners[(bestEdgeIdx + 1) % 4]!;

  // 沿参考面两侧裁剪入射边
  let clipped = clipSegment(e1, e2, tx, ty, refCenterT + ref.half);
  if (clipped.length < 2) return null;
  clipped = clipSegment(clipped[0]!, clipped[1]!, -tx, -ty, -(refCenterT - ref.half));
  if (clipped.length === 0) return null;

  const contacts: ContactPoint[] = [];
  for (const pt of clipped) {
    const depth = refFaceOffset - (pt.x * refNx + pt.y * refNy);
    if (depth >= -0.05) {
      contacts.push({ x: pt.x, y: pt.y, penetration: Math.max(0, depth) });
    }
  }
  if (contacts.length === 0) return null;

  return { nx: bestNx, ny: bestNy, contacts };
}

export class ToyboxWorld {
  width: number;
  height: number;
  mode: ToyboxMode;
  bodies: ToyboxBody[] = [];

  grabbedId: string | null = null;
  private grabLocalX = 0;
  private grabLocalY = 0;
  private pointerX = 0;
  private pointerY = 0;
  private pointerVx = 0;
  private pointerVy = 0;

  private stillSeconds = 0;
  private pendingTosses: { id: string; delay: number; vx: number; vy: number; omega: number }[] = [];
  sleeping = false;

  constructor(width: number, height: number, mode: ToyboxMode = 'free') {
    this.width = Math.max(200, width);
    this.height = Math.max(120, height);
    this.mode = mode;
  }

  /** 生成或重置全部积木，默认可先贴底静置再配合 tossWave 自然升起散落。 */
  resetBodies(specs: readonly ToyboxBodySpec[], settled = false): void {
    this.grabbedId = null;
    this.pendingTosses = [];
    this.stillSeconds = 0;
    this.sleeping = settled;

    const n = specs.length;
    if (n === 0) {
      this.bodies = [];
      return;
    }

    if (settled) {
      // Reduced Motion 静置紧凑排布：按底边齐整贴地，零下落动画
      this.bodies = this.layoutSettled(specs);
      return;
    }

    const bucketCounts = [0, 0, 0, 0];
    this.bodies = specs.map((spec, idx) => {
      const half = spec.size / 2;
      const mass = Math.max(0.5, (spec.size * spec.size) / 1600);
      const inertia = (mass * spec.size * spec.size) / 6;
      const bIdx = Math.max(0, Math.min(3, spec.bucket));
      const rankInBucket = bucketCounts[bIdx]!;
      bucketCounts[bIdx] = rankInBucket + 1;

      const r1 = hash01(`${spec.id}-x-${idx}`);
      const r2 = hash01(`${spec.id}-a-${idx}`);
      const bnd =
        this.mode === 'buckets'
          ? {
              minX: bIdx * (this.width / 4) + half + 8,
              maxX: (bIdx + 1) * (this.width / 4) - half - 8,
            }
          : {
              minX: half + 16,
              maxX: Math.max(half + 20, this.width - half - 16),
            };

      const spanX = Math.max(4, bnd.maxX - bnd.minX);
      // 尽量均匀铺开，同时保留一点自然随机偏置
      const baseFrac =
        this.mode === 'buckets'
          ? ((rankInBucket % 3) + 0.5) / 3
          : (idx + 0.5) / Math.max(1, n);
      const jitter = (r1 - 0.5) * 0.28;
      const frac = Math.max(0.05, Math.min(0.95, baseFrac + jitter));
      const x = bnd.minX + frac * spanX;
      const row = this.mode === 'buckets' ? Math.floor(rankInBucket / 3) : Math.floor(idx / Math.max(4, Math.floor(this.width / 68)));
      const y = Math.max(half + 6, Math.min(this.height * 0.52, half + 10 + row * 38 + r1 * 18));

      return {
        id: spec.id,
        x,
        y,
        vx: (r1 - 0.5) * 85,
        vy: 30 + r2 * 70,
        angle: (r2 - 0.5) * 0.55,
        omega: (r1 - 0.5) * 1.6,
        size: spec.size,
        half,
        mass,
        invMass: 1 / mass,
        invInertia: 1 / inertia,
        bucket: bIdx,
      };
    });
  }

  /** 贴底居中静置排布（用于首帧贴地起点、以及 Reduced Motion 静态展示）。 */
  private layoutSettled(specs: readonly ToyboxBodySpec[]): ToyboxBody[] {
    const out: ToyboxBody[] = [];
    const gap = 8;

    const placeRows = (items: readonly ToyboxBodySpec[], minX: number, maxX: number) => {
      const availW = Math.max(40, maxX - minX);
      const rows: ToyboxBodySpec[][] = [];
      let curRow: ToyboxBodySpec[] = [];
      let curW = 0;
      for (const spec of items) {
        const nextW = curRow.length === 0 ? spec.size : curW + gap + spec.size;
        if (nextW > availW && curRow.length > 0) {
          rows.push(curRow);
          curRow = [spec];
          curW = spec.size;
        } else {
          curRow.push(spec);
          curW = nextW;
        }
      }
      if (curRow.length > 0) rows.push(curRow);

      let rowBottom = this.height - 6;
      for (const row of rows) {
        const rowW = row.reduce((acc, s) => acc + s.size, 0) + Math.max(0, row.length - 1) * gap;
        const rowMaxH = row.reduce((acc, s) => Math.max(acc, s.size), 0);
        let curX = minX + Math.max(0, (availW - rowW) / 2);
        for (const spec of row) {
          const half = spec.size / 2;
          const mass = Math.max(0.5, (spec.size * spec.size) / 1600);
          out.push({
            id: spec.id,
            x: curX + half,
            y: Math.max(half + 6, rowBottom - half),
            vx: 0,
            vy: 0,
            angle: 0,
            omega: 0,
            size: spec.size,
            half,
            mass,
            invMass: 1 / mass,
            invInertia: 6 / (mass * spec.size * spec.size),
            bucket: spec.bucket,
          });
          curX += spec.size + gap;
        }
        rowBottom -= rowMaxH + gap;
      }
    };

    if (this.mode === 'buckets') {
      const colW = this.width / 4;
      for (let b = 0; b < 4; b += 1) {
        const items = specs.filter((s) => s.bucket === b);
        placeRows(items, b * colW + 8, (b + 1) * colW - 8);
      }
      return out;
    }

    placeRows(specs, 18, this.width - 18);
    return out;
  }

  resize(width: number, height: number): void {
    const nextW = Math.max(200, width);
    const nextH = Math.max(120, height);
    if (Math.abs(nextW - this.width) < 1 && Math.abs(nextH - this.height) < 1) return;
    const scaleX = nextW / this.width;
    this.width = nextW;
    this.height = nextH;
    for (const b of this.bodies) {
      b.x *= scaleX;
      const bnd = boundsForBody(b, this.width, this.mode);
      b.x = Math.max(bnd.minX + b.half, Math.min(bnd.maxX - b.half, b.x));
      b.y = Math.min(this.height - b.half - 2, b.y);
    }
    this.wake();
  }

  setMode(mode: ToyboxMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    for (const b of this.bodies) {
      if (mode === 'buckets') {
        const colW = this.width / 4;
        const targetX = (b.bucket + 0.5) * colW;
        // 顺滑弹入各自的分期槽，不瞬移卡墙
        b.x = Math.max(
          b.bucket * colW + b.half + DIVIDER_HALF_W + 2,
          Math.min((b.bucket + 1) * colW - b.half - DIVIDER_HALF_W - 2, targetX + (hash01(b.id) - 0.5) * (colW * 0.45)),
        );
        b.y = Math.max(b.half + 12, b.y - 34 - hash01(`${b.id}-y`) * 42);
        b.vy = -120 - hash01(`${b.id}-v`) * 140;
        b.vx = (hash01(`${b.id}-vx`) - 0.5) * 90;
        b.omega = (hash01(`${b.id}-w`) - 0.5) * 3;
      } else {
        b.vy -= 140 + hash01(`${b.id}-free`) * 130;
        b.vx += (hash01(`${b.id}-fx`) - 0.5) * 180;
        b.omega += (hash01(`${b.id}-fw`) - 0.5) * 3.5;
      }
    }
    this.wake();
  }

  /**
   * 滚动到底部时的自然涟漪升起再散落：
   * 从当前贴底位置按从左到右 ~180ms 微波浪依次轻盈腾空，留足滞空弧线后再自然回落重排。
   */
  tossWave(): void {
    if (this.bodies.length === 0) return;
    this.pendingTosses = [];
    const safeH = Math.max(180, this.height);
    for (let i = 0; i < this.bodies.length; i += 1) {
      const b = this.bodies[i]!;
      const normX = Math.max(0, Math.min(1, b.x / Math.max(1, this.width)));
      const r1 = Math.random();
      const r2 = Math.random();
      // 按画布高度反算精确起跳初速，使积木优雅升至 44%–72% 高度，不猛撞顶边
      const availRise = Math.max(90, Math.min(b.y - b.half - 44, safeH * 0.72));
      const targetRise = Math.max(85, availRise * (0.58 + r1 * 0.36));
      const vy = -Math.sqrt(2 * GRAVITY * targetRise);
      const vx = (r2 - 0.5) * (this.mode === 'buckets' ? 140 : 240);
      const omega = (r1 - 0.5) * 4.8;
      const delay = normX * 0.16 + r2 * 0.04;
      this.pendingTosses.push({ id: b.id, delay, vx, vy, omega });
    }
    this.wake();
  }

  /** 「摇一摇」向上轻抛整堆积木并赋予随机旋转。 */
  shake(): void {
    this.pendingTosses = [];
    for (let i = 0; i < this.bodies.length; i += 1) {
      const b = this.bodies[i]!;
      const r1 = Math.random();
      const r2 = Math.random();
      const availRise = Math.max(110, Math.min(b.y - b.half - 34, this.height * 0.76));
      const vy = -Math.sqrt(2 * GRAVITY * availRise * (0.65 + r1 * 0.35));
      b.vy = Math.min(b.vy, vy);
      b.vx += (r2 - 0.5) * 320;
      b.omega += (r1 - 0.5) * 6.4;
    }
    this.wake();
  }

  wake(): void {
    this.stillSeconds = 0;
    this.sleeping = false;
  }

  /** 命中测试（反序优先最上层刚体）。 */
  hitTest(px: number, py: number): ToyboxBody | null {
    for (let i = this.bodies.length - 1; i >= 0; i -= 1) {
      const b = this.bodies[i]!;
      const dx = px - b.x;
      const dy = py - b.y;
      const c = Math.cos(-b.angle);
      const s = Math.sin(-b.angle);
      const lx = dx * c - dy * s;
      const ly = dx * s + dy * c;
      if (Math.abs(lx) <= b.half + 2 && Math.abs(ly) <= b.half + 2) {
        return b;
      }
    }
    return null;
  }

  grab(id: string, px: number, py: number): void {
    const b = this.bodies.find((it) => it.id === id);
    if (!b) return;
    const dx = px - b.x;
    const dy = py - b.y;
    const c = Math.cos(-b.angle);
    const s = Math.sin(-b.angle);
    this.grabbedId = id;
    this.grabLocalX = dx * c - dy * s;
    this.grabLocalY = dx * s + dy * c;
    this.pointerX = px;
    this.pointerY = py;
    this.pointerVx = 0;
    this.pointerVy = 0;
    this.wake();
  }

  movePointer(px: number, py: number, dtSec: number): void {
    const safeDt = Math.max(0.004, Math.min(0.05, dtSec));
    const instVx = (px - this.pointerX) / safeDt;
    const instVy = (py - this.pointerY) / safeDt;
    // 指数平滑指针速度，松手抛掷手感跟手且不毛刺
    this.pointerVx = this.pointerVx * 0.55 + instVx * 0.45;
    this.pointerVy = this.pointerVy * 0.55 + instVy * 0.45;
    this.pointerX = px;
    this.pointerY = py;
    if (this.grabbedId) this.wake();
  }

  release(): void {
    if (!this.grabbedId) return;
    const b = this.bodies.find((it) => it.id === this.grabbedId);
    if (b) {
      b.vx = Math.max(-MAX_SPEED, Math.min(MAX_SPEED, this.pointerVx * 0.82));
      b.vy = Math.max(-MAX_SPEED, Math.min(MAX_SPEED, this.pointerVy * 0.82));
      // 甩动时给一点轻度角动量更自然
      b.omega = Math.max(-MAX_OMEGA, Math.min(MAX_OMEGA, b.omega + (this.pointerVx * 0.0035)));
    }
    this.grabbedId = null;
    this.wake();
  }

  /** 推进一帧物理仿真（内部固定 2 子步 + 5 次冲量迭代），返回是否仍处于活跃运动态。 */
  step(dtSec: number): boolean {
    if (this.sleeping) return false;
    const clampedDt = Math.min(Math.max(dtSec, 0.001), 1 / 30);

    // 推进涟漪起跳队列：到点的积木原地优雅腾空
    if (this.pendingTosses.length > 0) {
      const remaining: typeof this.pendingTosses = [];
      for (const t of this.pendingTosses) {
        t.delay -= clampedDt;
        if (t.delay <= 0) {
          const b = this.bodies.find((it) => it.id === t.id);
          if (b && b.id !== this.grabbedId) {
            b.vy = Math.min(b.vy, t.vy);
            b.vx += t.vx;
            b.omega += t.omega;
          }
        } else {
          remaining.push(t);
        }
      }
      this.pendingTosses = remaining;
    }

    const substeps = 2;
    const h = clampedDt / substeps;

    for (let s = 0; s < substeps; s += 1) {
      this.stepSub(h);
    }

    // 自动休眠检测：无人抓取、无待起跳波浪且全部积木速度/角速度归于极低并持续 450ms → 停机 0% CPU
    if (this.grabbedId !== null || this.pendingTosses.length > 0) {
      this.stillSeconds = 0;
      return true;
    }

    let maxLin = 0;
    let maxAng = 0;
    for (const b of this.bodies) {
      const spd = Math.hypot(b.vx, b.vy);
      if (spd > maxLin) maxLin = spd;
      const ang = Math.abs(b.omega);
      if (ang > maxAng) maxAng = ang;
    }

    if (maxLin < 14 && maxAng < 0.18) {
      this.stillSeconds += clampedDt;
      if (this.stillSeconds >= 0.45) {
        for (const b of this.bodies) {
          b.vx = 0;
          b.vy = 0;
          b.omega = 0;
        }
        this.sleeping = true;
        return false;
      }
    } else {
      this.stillSeconds = 0;
    }

    return true;
  }

  private stepSub(dt: number): void {
    // 1. 外力（重力 + 鼠标弹簧牵引）
    for (const b of this.bodies) {
      if (b.id === this.grabbedId) {
        const c = Math.cos(b.angle);
        const s = Math.sin(b.angle);
        const worldGrabX = b.x + this.grabLocalX * c - this.grabLocalY * s;
        const worldGrabY = b.y + this.grabLocalX * s + this.grabLocalY * c;
        const errX = this.pointerX - worldGrabX;
        const errY = this.pointerY - worldGrabY;
        const k = 320;
        const damp = 24;
        const fx = errX * k - b.vx * damp;
        const fy = errY * k - b.vy * damp;
        b.vx += fx * dt;
        b.vy += fy * dt;
        // 偏心抓取产生自然垂挂扭矩
        const rx = worldGrabX - b.x;
        const ry = worldGrabY - b.y;
        const torque = (rx * fy - ry * fx) * 0.18;
        b.omega += torque * b.invInertia * dt;
        b.omega *= 0.88;
      } else {
        b.vy += GRAVITY * dt;
      }

      b.vx *= LINEAR_DAMPING;
      b.vy *= LINEAR_DAMPING;
      b.omega *= ANGULAR_DAMPING;

      // 速度上限防护
      const spd = Math.hypot(b.vx, b.vy);
      if (spd > MAX_SPEED) {
        const sc = MAX_SPEED / spd;
        b.vx *= sc;
        b.vy *= sc;
      }
      b.omega = Math.max(-MAX_OMEGA, Math.min(MAX_OMEGA, b.omega));

      b.x += b.vx * dt;
      b.y += b.vy * dt;
      b.angle += b.omega * dt;
    }

    // 2. 收集本子步的全部刚体对流形
    const manifolds: { a: ToyboxBody; b: ToyboxBody; m: Manifold }[] = [];
    const n = this.bodies.length;
    for (let i = 0; i < n; i += 1) {
      const a = this.bodies[i]!;
      for (let j = i + 1; j < n; j += 1) {
        const b = this.bodies[j]!;
        if (this.mode === 'buckets' && a.bucket !== b.bucket) continue;
        const m = collideOBB(a, b);
        if (m) manifolds.push({ a, b, m });
      }
    }

    // 3. 迭代求解碰撞冲量 + 墙壁接触
    const iterations = 5;
    for (let it = 0; it < iterations; it += 1) {
      for (const { a, b, m } of manifolds) {
        this.resolvePairImpulse(a, b, m);
      }
      for (const b of this.bodies) {
        this.resolveWalls(b, it === iterations - 1);
      }
    }

    // 4. 位置穿插修正（防堆叠下陷）
    for (const { a, b, m } of manifolds) {
      let maxPen = 0;
      for (const c of m.contacts) {
        if (c.penetration > maxPen) maxPen = c.penetration;
      }
      const corr = Math.max(0, maxPen - POS_CORRECTION_SLOP) * POS_CORRECTION_PERCENT;
      const invSum = a.invMass + b.invMass;
      if (corr > 0 && invSum > 0) {
        const cx = (m.nx * corr) / invSum;
        const cy = (m.ny * corr) / invSum;
        a.x -= cx * a.invMass;
        a.y -= cy * a.invMass;
        b.x += cx * b.invMass;
        b.y += cy * b.invMass;
      }
    }
  }

  private resolvePairImpulse(a: ToyboxBody, b: ToyboxBody, m: Manifold): void {
    const count = m.contacts.length;
    if (count === 0) return;

    for (const ct of m.contacts) {
      const rax = ct.x - a.x;
      const ray = ct.y - a.y;
      const rbx = ct.x - b.x;
      const rby = ct.y - b.y;

      const rvx = b.vx - b.omega * rby - (a.vx - a.omega * ray);
      const rvy = b.vy + b.omega * rbx - (a.vy + a.omega * rax);

      const velAlongNormal = rvx * m.nx + rvy * m.ny;
      if (velAlongNormal > 0) continue;

      const raCrossN = rax * m.ny - ray * m.nx;
      const rbCrossN = rbx * m.ny - rby * m.nx;
      const invMassSum =
        a.invMass +
        b.invMass +
        raCrossN * raCrossN * a.invInertia +
        rbCrossN * rbCrossN * b.invInertia;
      if (invMassSum <= 0) continue;

      const e = Math.abs(velAlongNormal) > RESTITUTION_VEL_THRESHOLD ? RESTITUTION : 0;
      const j = (-(1 + e) * velAlongNormal) / (invMassSum * count);
      const impX = j * m.nx;
      const impY = j * m.ny;

      a.vx -= impX * a.invMass;
      a.vy -= impY * a.invMass;
      a.omega -= (rax * impY - ray * impX) * a.invInertia;

      b.vx += impX * b.invMass;
      b.vy += impY * b.invMass;
      b.omega += (rbx * impY - rby * impX) * b.invInertia;

      // 切向库仑摩擦
      const rvx2 = b.vx - b.omega * rby - (a.vx - a.omega * ray);
      const rvy2 = b.vy + b.omega * rbx - (a.vy + a.omega * rax);
      const vn2 = rvx2 * m.nx + rvy2 * m.ny;
      let tx = rvx2 - vn2 * m.nx;
      let ty = rvy2 - vn2 * m.ny;
      const tLen = Math.hypot(tx, ty);
      if (tLen > 1e-4) {
        tx /= tLen;
        ty /= tLen;
        const raCrossT = rax * ty - ray * tx;
        const rbCrossT = rbx * ty - rby * tx;
        const tInvMass =
          a.invMass +
          b.invMass +
          raCrossT * raCrossT * a.invInertia +
          rbCrossT * rbCrossT * b.invInertia;
        let jt = -(rvx2 * tx + rvy2 * ty) / (tInvMass * count);
        const maxJt = j * FRICTION;
        jt = Math.max(-maxJt, Math.min(maxJt, jt));
        const fX = jt * tx;
        const fY = jt * ty;

        a.vx -= fX * a.invMass;
        a.vy -= fY * a.invMass;
        a.omega -= (rax * fY - ray * fX) * a.invInertia;

        b.vx += fX * b.invMass;
        b.vy += fY * b.invMass;
        b.omega += (rbx * fY - rby * fX) * b.invInertia;
      }
    }
  }

  private resolveWalls(b: ToyboxBody, clampPos: boolean): void {
    const corners = getCorners(b);
    const { minX, maxX } = boundsForBody(b, this.width, this.mode);
    const minY = 4;
    const maxY = this.height - 4;

    let minCornerX = Infinity;
    let maxCornerX = -Infinity;
    let minCornerY = Infinity;
    let maxCornerY = -Infinity;

    for (const c of corners) {
      if (c.x < minCornerX) minCornerX = c.x;
      if (c.x > maxCornerX) maxCornerX = c.x;
      if (c.y < minCornerY) minCornerY = c.y;
      if (c.y > maxCornerY) maxCornerY = c.y;
    }

    const applyWallContact = (nx: number, ny: number, depth: number) => {
      // 逐角求解所有贴墙/贴地接触点（双角独立承重，彻底消除方块放平后的左右微晃）
      const hitCorners: Vec2[] = [];
      for (const c of corners) {
        const pen =
          ny < 0
            ? c.y - maxY
            : ny > 0
              ? minY - c.y
              : nx > 0
                ? minX - c.x
                : c.x - maxX;
        if (pen > -0.25) {
          hitCorners.push(c);
        }
      }
      if (hitCorners.length === 0) return;

      const count = hitCorners.length;
      for (const pt of hitCorners) {
        const rx = pt.x - b.x;
        const ry = pt.y - b.y;
        const vx = b.vx - b.omega * ry;
        const vy = b.vy + b.omega * rx;
        const vn = vx * nx + vy * ny;

        if (vn < 0) {
          const rCrossN = rx * ny - ry * nx;
          const invDenom = b.invMass + rCrossN * rCrossN * b.invInertia;
          const e = Math.abs(vn) > RESTITUTION_VEL_THRESHOLD ? RESTITUTION : 0;
          const j = (-(1 + e) * vn) / (invDenom * count);
          b.vx += j * nx * b.invMass;
          b.vy += j * ny * b.invMass;
          b.omega += (rx * (j * ny) - ry * (j * nx)) * b.invInertia;

          // 地面/墙面切向摩擦
          const tx = -ny;
          const ty = nx;
          const vt = (b.vx - b.omega * ry) * tx + (b.vy + b.omega * rx) * ty;
          const rCrossT = rx * ty - ry * tx;
          const tInv = b.invMass + rCrossT * rCrossT * b.invInertia;
          let jt = -vt / (tInv * count);
          const maxJt = j * (FRICTION * 1.25);
          jt = Math.max(-maxJt, Math.min(maxJt, jt));
          b.vx += jt * tx * b.invMass;
          b.vy += jt * ty * b.invMass;
          b.omega += (rx * (jt * ty) - ry * (jt * tx)) * b.invInertia;
        }
      }

      // 落地双角贴平时抑制微小摆动角速度，确保迅速进入零功耗休眠
      if (ny < 0 && count >= 2 && Math.abs(b.omega) < 0.8) {
        b.omega *= 0.82;
      }

      if (clampPos && depth > 0) {
        b.x += nx * depth;
        b.y += ny * depth;
      }
    };

    if (maxCornerY > maxY) applyWallContact(0, -1, maxCornerY - maxY);
    if (minCornerY < minY) applyWallContact(0, 1, minY - minCornerY);
    if (minCornerX < minX) applyWallContact(1, 0, minX - minCornerX);
    if (maxCornerX > maxX) applyWallContact(-1, 0, maxCornerX - maxX);
  }
}
