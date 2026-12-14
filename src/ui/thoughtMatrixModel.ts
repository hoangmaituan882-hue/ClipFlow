// 全局统一 AI 点阵思维状态（ThoughtMatrix）纯数据与几何运动模型：
// - 从自由文本 reasoning 智能提炼结构化思考步骤（标题 + 简述 + 权重）
// - Bayer 4×4 有序抖动场（Act 1 实时半色调思考波 + 右沿强调色写入头）
// - 基于真实步骤权重生成确定性山峰点阵轮廓（同一份 profile 旋转 90° 即为竖向时间轨，保证每颗点 1:1 物理连续）
// - 90° 抛物线丝带弧线展开 / 收拢坐标插值与自上而下扫描波算法

export interface ThoughtStep {
  id: string;
  title: string;
  detail?: string;
  /** 思考权重（影响点阵柱高与竖向轨段行数） */
  weight?: number;
}

export interface VerticalStepSlice {
  stepIndex: number;
  startRow: number;
  endRow: number;
}

export interface PairedMatrixDot {
  /** 山峰列号（旋转 90° 后即竖向轨行号，0..M-1） */
  col: number;
  /** 距山峰基线的格数（0 为底线 / 旋转后为左侧脊线） */
  level: number;
  /** 胶囊内横向山峰坐标 */
  hX: number;
  hY: number;
  /** 展开态左对齐竖向轨坐标 */
  vX: number;
  vY: number;
}

const BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
] as const;

/** 确定性字符串哈希（32 位无符号整数），用于驱动同一条消息稳定的波形纹理。 */
export function hashSeed(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function hash01(seed: string): number {
  return (hashSeed(seed) % 10_000) / 10_000;
}

/** 4×4 Bayer 有序抖动阈值（0..1），营造视频中清晰锐利的印刷网点/电子墨水质感。 */
export function bayer4Threshold(col: number, row: number): number {
  const r = ((row % 4) + 4) % 4;
  const c = ((col % 4) + 4) % 4;
  return (BAYER_4X4[r]![c]! + 0.5) / 16;
}

/**
 * 评估 Act 1 实时思考点阵在 (col, row) 处的密度场（0..1）：
 * - 有机双频波纹自左向右稳定流淌，经 Bayer 4×4 抖动化为利落的棋盘网点云团
 * - 左沿轻柔渐入，右沿汇聚到 ClipFlow 系统强调色写入头
 */
export function evalLiveBayerField(
  col: number,
  row: number,
  cols: number,
  rows: number,
  elapsedSec: number,
  seedInt: number,
  energy: number,
): number {
  const phase = (seedInt % 997) * 0.017;
  const speed = 7.4 + Math.min(3.6, Math.log1p(Math.max(0, energy)) * 0.55);
  // 负号使波峰自左向右流动，源源不断汇入右侧强调色前沿
  const u = col - elapsedSec * speed;
  const v = row - (rows - 1) * 0.5;

  const w1 = Math.sin(u * 0.24 + v * 0.42 + phase);
  const w2 = Math.cos(u * 0.14 - v * 0.65 + phase * 1.7 + elapsedSec * 1.15);
  const w3 = Math.sin((col + row * 1.35) * 0.36 - elapsedSec * 4.4 + phase * 0.6);

  // 合成有机云团密度（均值约 0.56，保留明暗呼吸空洞）
  let density = 0.55 + 0.27 * w1 + 0.19 * w2 + 0.11 * w3;

  // 左沿 4 列柔和羽化渐入，右沿 6 列微幅聚拢增密
  const leftFade = Math.min(1, (col + 0.8) / 4.2);
  const rightPull = col >= cols - 7 ? 0.08 * ((col - (cols - 7)) / 7) : 0;

  // 初始 260ms 由稀疏水平扫描点柔和铺开，呼应视频 00:00 开场帧
  const boot = Math.min(1, 0.32 + elapsedSec * 2.6);

  density = (density + rightPull) * (0.42 + 0.58 * leftFade) * boot;
  return Math.max(0, Math.min(1, density));
}

function cleanLine(s: string): string {
  return s
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*•]\s+/, '')
    .replace(/^\d+[.)、]\s+/, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function clampText(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * 将模型流式吐出的自由 reasoning 文本智能拆分为 1–5 条可阅读步骤，
 * 用于 90° 竖向点阵时间轨展示；原文完整保留供按需展开查阅。
 */
export function extractReasoningSteps(reasoning: string | null | undefined, isZh: boolean): ThoughtStep[] {
  const raw = (reasoning ?? '').trim();
  if (!raw) return [];

  // 优先按空行或 Markdown 小标题切块
  const blocks = raw
    .split(/\n{2,}|(?=\n#{1,4}\s+)|(?=\n\*\*[^*\n]{2,36}\*\*)/)
    .map((b) => b.trim())
    .filter(Boolean);

  const chunks = blocks.length > 1 ? blocks : raw.split(/\n+/).map((l) => l.trim()).filter(Boolean);

  // 过碎时合并相邻短句，保持 2–5 条清朗可读的步骤节奏
  const merged: string[] = [];
  for (const ch of chunks) {
    if (merged.length > 0 && ch.length < 24 && merged[merged.length - 1]!.length < 140) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${ch}`;
    } else {
      merged.push(ch);
    }
  }

  const picked = merged.slice(0, 5);
  return picked.map((block, idx) => {
    const lines = block.split(/\n+/).map(cleanLine).filter(Boolean);
    const first = lines[0] ?? cleanLine(block);
    const rest = lines.slice(1).join(' ');

    // 尝试提取「标题：说明」或首句作为步骤标题
    const boldMatch = block.match(/^\*\*([^*\n]{2,32})\*\*[：:.\s]*(.*)$/s);
    if (boldMatch) {
      const title = clampText(cleanLine(boldMatch[1]!), 26);
      const body = cleanLine(boldMatch[2] || rest);
      return {
        id: `rs-${idx}`,
        title: title || (isZh ? `思考步骤 ${idx + 1}` : `Step ${idx + 1}`),
        detail: body ? clampText(body, 88) : undefined,
        weight: Math.max(1, block.length),
      };
    }

    const colonMatch = first.match(/^([^：:。.!?？]{2,22})[：:]\s*(.+)$/);
    if (colonMatch) {
      return {
        id: `rs-${idx}`,
        title: clampText(colonMatch[1]!, 24),
        detail: clampText(rest ? `${colonMatch[2]} ${rest}` : colonMatch[2]!, 88),
        weight: Math.max(1, block.length),
      };
    }

    const sentSplit = first.split(/(?<=[。.!?！？])\s+/);
    const title = clampText(sentSplit[0] || first, 26);
    const detailRaw = [...sentSplit.slice(1), rest].filter(Boolean).join(' ').trim();
    return {
      id: `rs-${idx}`,
      title: title || (isZh ? `思考步骤 ${idx + 1}` : `Step ${idx + 1}`),
      detail: detailRaw ? clampText(detailRaw, 88) : undefined,
      weight: Math.max(1, block.length),
    };
  });
}

/**
 * 基于真实步骤权重生成雕塑感「山峰点阵思维指纹」（每列柱高 1..maxHeight）。
 * 同一份 profile 同时驱动胶囊横向山峰与 90° 顺时针旋转后的左对齐竖向时间轨，
 * 确保展开/收起时每颗像素点一一对应、真实连贯。
 */
export function buildThoughtProfile(
  steps: readonly ThoughtStep[],
  cols: number,
  maxHeight: number,
  seed = 'clipflow',
): number[] {
  const nCols = Math.max(6, cols);
  const maxH = Math.max(3, maxHeight);
  const effectiveSteps =
    steps.length >= 2
      ? steps
      : steps.length === 1
        ? [
            { id: 'pre', title: '', weight: (steps[0]!.weight ?? 1) * 0.58 },
            steps[0]!,
            { id: 'post', title: '', weight: (steps[0]!.weight ?? 1) * 0.72 },
          ]
        : [
            { id: 's0', title: '', weight: 1.15 },
            { id: 's1', title: '', weight: 2.35 },
            { id: 's2', title: '', weight: 1.85 },
          ];

  const weights = effectiveSteps.map((s, i) => Math.max(0.4, s.weight ?? 1 + hash01(`${seed}-${i}`)));
  const maxW = Math.max(1, ...weights);

  // 为每个步骤构造峰心与适度锐利的山峰宽度，拉开峰谷层次
  const spanPerStep = nCols / weights.length;
  const peaks = weights.map((w, i) => ({
    center: ((i + 0.5) / weights.length) * (nCols - 1),
    sigma: Math.max(1.35, spanPerStep * 0.34),
    amp: 0.44 + (w / maxW) * 0.56,
  }));

  const out: number[] = [];
  for (let c = 0; c < nCols; c += 1) {
    let val = 0.14;
    for (const pk of peaks) {
      const dist = (c - pk.center) / pk.sigma;
      const contrib = pk.amp * Math.exp(-0.5 * dist * dist);
      if (contrib > val) val = contrib;
    }
    // 两端山脚自然低收（最外侧落回 1 格），轮廓更似雕塑山脉
    const edgeDist = Math.min(c, nCols - 1 - c);
    const edgeScale = edgeDist === 0 ? 0.24 : edgeDist === 1 ? 0.52 : edgeDist === 2 ? 0.8 : 1;
    const jitter = (hash01(`${seed}-col-${c}`) - 0.5) * 0.12;
    const norm = Math.max(0.1, Math.min(1, (val + jitter) * edgeScale));
    out.push(Math.max(1, Math.min(maxH, Math.round(norm * maxH))));
  }
  return out;
}

/** 将结构化步骤按权重精确映射到竖向点阵轨的行区间，用于悬停与扫描波高亮同步。 */
export function mapStepRanges(steps: readonly ThoughtStep[], totalRows: number): VerticalStepSlice[] {
  const n = steps.length;
  if (n === 0 || totalRows <= 0) return [];
  const weights = steps.map((s) => Math.max(1, s.weight ?? 1));
  const sumW = weights.reduce((acc, w) => acc + w, 0);

  const slices: VerticalStepSlice[] = [];
  let cursor = 0;
  for (let i = 0; i < n; i += 1) {
    const remainingSteps = n - i - 1;
    const remainingRows = totalRows - cursor;
    const ideal = Math.max(2, Math.round((weights[i]! / sumW) * totalRows));
    const span =
      i === n - 1
        ? Math.max(1, remainingRows)
        : Math.max(1, Math.min(remainingRows - remainingSteps, ideal));
    slices.push({ stepIndex: i, startRow: cursor, endRow: cursor + span });
    cursor += span;
  }
  return slices;
}

/**
 * 构建胶囊内横向山峰与展开态左对齐竖向轨之间的 1:1 成对点阵坐标。
 * 每一列 col 顺时针旋转 90° 后对应竖向第 col 行，基线 level=0 贴合左侧脊线。
 */
export function buildPairedDots(params: {
  profile: readonly number[];
  badgeOriginX: number;
  badgeOriginY: number;
  badgeStep: number;
  badgeRows: number;
  trackOriginX: number;
  trackOriginY: number;
  trackColStep: number;
  trackRowStep: number;
}): PairedMatrixDot[] {
  const {
    profile,
    badgeOriginX,
    badgeOriginY,
    badgeStep,
    badgeRows,
    trackOriginX,
    trackOriginY,
    trackColStep,
    trackRowStep,
  } = params;
  const dots: PairedMatrixDot[] = [];
  for (let col = 0; col < profile.length; col += 1) {
    const h = Math.max(1, profile[col]!);
    for (let level = 0; level < h; level += 1) {
      dots.push({
        col,
        level,
        hX: badgeOriginX + col * badgeStep,
        hY: badgeOriginY + (badgeRows - 1 - level) * badgeStep,
        vX: trackOriginX + level * trackColStep,
        vY: trackOriginY + col * trackRowStep,
      });
    }
  }
  return dots;
}

function easeOutQuart(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  const inv = 1 - clamped;
  return 1 - inv * inv * inv * inv;
}

function easeInOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return clamped < 0.5 ? 4 * clamped * clamped * clamped : 1 - Math.pow(-2 * clamped + 2, 3) / 2;
}

/**
 * 计算单颗像素点在 90° 丝带弧线展开（unfurl）或逆向折回（fold）中的精确坐标：
 * - unfurl：左列率先脱壳下摆，其余列依次延迟剥离，形成视频 00:05 标志性的 J 形丝带甩尾弧线
 * - fold：整体更紧凑地斜向收拢，直落回胶囊左侧山峰槽位（视频 00:08）
 */
export function evalRibbonDot(
  dot: PairedMatrixDot,
  totalCols: number,
  progress: number,
  direction: 'unfurl' | 'fold',
): { x: number; y: number } {
  const colNorm = totalCols <= 1 ? 0 : dot.col / (totalCols - 1);
  const tClamped = Math.max(0, Math.min(1, progress));

  if (direction === 'unfurl') {
    const stagger = 0.28;
    const delay = colNorm * stagger;
    const local = Math.max(0, Math.min(1, (tClamped - delay) / (1 - stagger)));
    const e = easeOutQuart(local);
    const inv = 1 - e;

    const sx = dot.hX;
    const sy = dot.hY;
    const ex = dot.vX;
    const ey = dot.vY;
    const dist = Math.hypot(ex - sx, ey - sy);
    // 向右下弯曲的二次贝塞尔控制点，使山峰像折扇般顺时针扫过 90°
    const bowX = (0.26 + 0.34 * colNorm) * Math.min(72, dist * 0.48);
    const cx = Math.max(sx, ex) + bowX;
    const cy = sy + (ey - sy) * (0.64 - 0.14 * colNorm);

    return {
      x: inv * inv * sx + 2 * inv * e * cx + e * e * ex,
      y: inv * inv * sy + 2 * inv * e * cy + e * e * ey,
    };
  }

  // fold：竖向轨 → 胶囊山峰（紧凑斜向折返）
  const stagger = 0.14;
  const delay = colNorm * stagger;
  const local = Math.max(0, Math.min(1, (tClamped - delay) / (1 - stagger)));
  const e = easeInOutCubic(local);
  const inv = 1 - e;

  const sx = dot.vX;
  const sy = dot.vY;
  const ex = dot.hX;
  const ey = dot.hY;
  const dist = Math.hypot(ex - sx, ey - sy);
  const cx = (sx + ex) * 0.5 - Math.min(18, dist * 0.12);
  const cy = (sy + ey) * 0.5 + Math.min(14, dist * 0.08);

  return {
    x: inv * inv * sx + 2 * inv * e * cx + e * e * ex,
    y: inv * inv * sy + 2 * inv * e * cy + e * e * ey,
  };
}

/** 计算展开落地后自上而下的强调色扫描波在行 r 处的混合权重（0..1）。 */
export function evalScanBandIntensity(row: number, totalRows: number, scanProgress: number): number {
  if (scanProgress <= 0 || scanProgress >= 1 || totalRows <= 0) return 0;
  const bandHalf = Math.max(2.6, totalRows * 0.18);
  const head = -bandHalf + scanProgress * (totalRows + bandHalf * 2);
  const dist = Math.abs(row - head);
  if (dist >= bandHalf) return 0;
  return Math.pow(1 - dist / bandHalf, 1.45);
}

/** 将耗时格式化为紧凑简洁的秒数标签（如 `0s`、`3s`、`1m 12s`）。 */
export function formatThoughtSeconds(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.floor(ms / 1000))}s`;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return s === 0 ? `${m}m` : `${m}m ${s}s`;
}
