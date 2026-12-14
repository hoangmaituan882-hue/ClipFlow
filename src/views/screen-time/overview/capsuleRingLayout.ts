// 胶囊分段圆环图（Capsule Pill-Arc Donut）纯几何布局与弧路径工具：
// - 确保相邻圆头端点（stroke-linecap="round"）在任意占比分布下均保持清晰间隙绝不重叠
// - 支持极小占比自然折叠为正圆点，悬停时沿圆周弹性拉伸为圆润胶囊并联动微推邻段

export const RING_VIEW = 280;
export const RING_CX = 140;
export const RING_CY = 140;
export const RING_R = 104;
export const RING_STROKE = 34;

const TWO_PI = Math.PI * 2;
const START_OFFSET = -Math.PI * 0.72; // 从左上方起笔，最大主段落在左/上视觉重心，呼应视频构图
const CAP_HALF_ANGLE = Math.asin((RING_STROKE / 2) / RING_R);
const VISUAL_GAP_RAD = 5.5 / RING_R;
const MIN_ENDPOINT_GAP = CAP_HALF_ANGLE * 2 + VISUAL_GAP_RAD; // 相邻圆帽互不接触的最小端点夹角
const MIN_SWEEP = 0.001; // 折叠为正圆点时的最小弧长

export interface CapsulePaletteItem {
  light: string;
  dark: string;
  inkLight: string;
  inkDark: string;
}

/** 源自参考视频的高辨识柔和胶囊色板（浅色明快、深色收光不刺眼，文字对比度达标）。 */
export const CAPSULE_PALETTE: readonly CapsulePaletteItem[] = [
  { light: '#ff6b14', dark: '#ea5c0c', inkLight: '#1c1208', inkDark: '#fff6ef' }, // 活力橙
  { light: '#ffb81c', dark: '#e3a112', inkLight: '#1f1606', inkDark: '#1b1406' }, // 暖琥珀金
  { light: '#cc6ce7', dark: '#b458cf', inkLight: '#1c0f22', inkDark: '#fdf4ff' }, // 薰衣草紫
  { light: '#b8bcc4', dark: '#6d727d', inkLight: '#1d1d1f', inkDark: '#f5f5f7' }, // 雾银灰
  { light: '#f4d53c', dark: '#d8ba2a', inkLight: '#1f1905', inkDark: '#1b1605' }, // 柠檬黄
  { light: '#2d70ff', dark: '#3978ff', inkLight: '#ffffff', inkDark: '#ffffff' }, // 钴蓝
  { light: '#1eb955', dark: '#1fa44e', inkLight: '#072211', inkDark: '#f2fff6' }, // 鲜叶绿
  { light: '#8b95a5', dark: '#5a6270', inkLight: '#1a1d24', inkDark: '#f4f6fa' }, // 其余
];

export interface RingArcTarget {
  startAngle: number;
  endAngle: number;
  sweep: number;
  midAngle: number;
}

/**
 * 计算 N 个分段的起止圆弧角度。
 * - `hoveredIdx !== null` 时，悬停段获得弹性展开（小圆点拉长成饱满胶囊，大段轻度舒张），
 *   其余各段按比例平滑让位，同时始终保持圆帽间距恒定、整环闭合为 2π。
 */
export function computeCapsuleTargets(
  weights: readonly number[],
  hoveredIdx: number | null,
): RingArcTarget[] {
  const n = weights.length;
  if (n === 0) return [];
  if (n === 1) {
    const sweep = TWO_PI - MIN_ENDPOINT_GAP;
    const startAngle = START_OFFSET;
    const endAngle = startAngle + sweep;
    return [{ startAngle, endAngle, sweep, midAngle: startAngle + sweep / 2 }];
  }

  // 当分段较多导致最小间距略紧时，等比例微调间距保证永远有正向可用弧长
  const gap = Math.min(MIN_ENDPOINT_GAP, (TWO_PI * 0.86) / n);
  const availSweep = Math.max(n * MIN_SWEEP, TWO_PI - n * gap);

  const safeW = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const sumW = safeW.reduce((acc, w) => acc + w, 0);

  // 基础弧长：极小占比（< 7%）有意收束为精致小圆点，大占比自然占满圆弧
  const rawSweeps = safeW.map((w) => {
    const share = sumW > 0 ? w / sumW : 1 / n;
    if (share < 0.065 && n >= 4) return MIN_SWEEP;
    return Math.max(MIN_SWEEP, share * availSweep);
  });

  // 归一化基础弧长使总和严格等于 availSweep
  const rawSum = rawSweeps.reduce((acc, s) => acc + s, 0);
  const sweeps = rawSweeps.map((s) => (rawSum > 0 ? (s / rawSum) * availSweep : availSweep / n));

  // 悬停时让目标段沿圆周弹性张开（尤其小圆点拉伸为饱满胶囊），邻段按比例平滑让位
  if (hoveredIdx !== null && hoveredIdx >= 0 && hoveredIdx < n) {
    const cur = sweeps[hoveredIdx]!;
    const maxAllowed = Math.max(MIN_SWEEP, availSweep - (n - 1) * MIN_SWEEP);
    const desired = cur < 0.34 ? Math.max(cur + 0.3, 0.34) : cur + 0.08;
    const nextTarget = Math.min(maxAllowed, desired);
    const delta = nextTarget - cur;
    if (delta > 0) {
      const otherShrinkable = sweeps.reduce(
        (acc, s, idx) => (idx === hoveredIdx ? acc : acc + Math.max(0, s - MIN_SWEEP)),
        0,
      );
      if (otherShrinkable > 1e-4) {
        const applied = Math.min(delta, otherShrinkable);
        sweeps[hoveredIdx] = cur + applied;
        for (let i = 0; i < n; i += 1) {
          if (i === hoveredIdx) continue;
          const spare = Math.max(0, sweeps[i]! - MIN_SWEEP);
          sweeps[i] = sweeps[i]! - (spare / otherShrinkable) * applied;
        }
      }
    }
  }

  // 从起始角依次排布
  let cursor = START_OFFSET;
  const targets: RingArcTarget[] = [];
  for (let i = 0; i < n; i += 1) {
    const sw = sweeps[i]!;
    const startAngle = cursor;
    const endAngle = startAngle + sw;
    targets.push({
      startAngle,
      endAngle,
      sweep: sw,
      midAngle: startAngle + sw / 2,
    });
    cursor = endAngle + gap;
  }

  // 悬停时锚定目标段中点角度（让展开对称向两侧挤压邻段，鼠标下方永不漂移抖动）
  if (hoveredIdx !== null && hoveredIdx >= 0 && hoveredIdx < n) {
    const idle = computeCapsuleTargets(weights, null);
    const anchorShift = idle[hoveredIdx]!.midAngle - targets[hoveredIdx]!.midAngle;
    for (const t of targets) {
      t.startAngle += anchorShift;
      t.endAngle += anchorShift;
      t.midAngle += anchorShift;
    }
  }

  return targets;
}

/** 极坐标转 SVG 笛卡尔坐标。 */
export function polarPoint(cx: number, cy: number, r: number, angleRad: number): { x: number; y: number } {
  return {
    x: cx + Math.cos(angleRad) * r,
    y: cy + Math.sin(angleRad) * r,
  };
}

/** 生成圆头胶囊 SVG 弧路径（支持极小弧长退化为正圆点）。 */
export function describeCapsuleArc(
  cx: number,
  cy: number,
  r: number,
  startAngle: number,
  endAngle: number,
): string {
  const sweep = Math.max(MIN_SWEEP, Math.min(TWO_PI - 0.01, endAngle - startAngle));
  const a0 = startAngle;
  const a1 = startAngle + sweep;
  const p0 = polarPoint(cx, cy, r, a0);
  const p1 = polarPoint(cx, cy, r, a1);
  const largeArc = sweep > Math.PI ? 1 : 0;
  return `M ${p0.x.toFixed(2)} ${p0.y.toFixed(2)} A ${r.toFixed(2)} ${r.toFixed(2)} 0 ${largeArc} 1 ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
}
