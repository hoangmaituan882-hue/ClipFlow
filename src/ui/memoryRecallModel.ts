// ClipFlow 全站通用「视觉记忆召回（MemoryRecallStage）」纯视图与编排模型。
// 遵循 choreograph + apple-design + emil-design-eng：
// - 非均匀递减交错延迟（有机波浪而非机械节拍器）
// - 确定性空间散布（命中项分散落在不同行/列，聚拢 FLIP 轨迹自然交汇）
// - 零业务耦合：屏幕时间 / 灵动岛 / 剪贴板图库 / AI 助手均可直接复用

export type MemoryRecallPhase = 'scanning' | 'locking' | 'gathering' | 'settled';

export interface MemoryRecallItem {
  id: string;
  thumbUrl?: string;
  title: string;
  subtitle?: string;
  timeLabel?: string;
  badge?: string;
  starred?: boolean;
}

export interface ScanTile {
  key: string;
  item: MemoryRecallItem | null;
  matched: boolean;
  /** 命中项在精选行中的序号（0..k-1），非命中项为 -1 */
  matchRank: number;
  /** 锁框非均匀延迟（ms），随序递减形成自然波浪 */
  lockDelayMs: number;
  col: number;
  row: number;
}

export interface FlipDelta {
  dx: number;
  dy: number;
  sx: number;
  sy: number;
}

/** 非均匀有机锁框延迟阶梯（0 → 56 → 96 → 124 → 146 → 162ms，相邻步长递减） */
const LOCK_STAGGER_STEPS = [0, 56, 96, 124, 146, 162] as const;

export function lockDelayForRank(rank: number): number {
  if (rank <= 0) return 0;
  return LOCK_STAGGER_STEPS[Math.min(rank, LOCK_STAGGER_STEPS.length - 1)] ?? 162;
}

export function hashRecallSeed(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * 为命中项挑选空间分散的槽位，避免相邻堆在一起，让 Beat 2 锁框与 Beat 3 FLIP 聚拢更具视觉层次。
 */
export function pickSpreadSlots(
  totalSlots: number,
  cols: number,
  count: number,
  seed: string,
): number[] {
  const safeCount = Math.max(0, Math.min(count, totalSlots));
  if (safeCount === 0) return [];
  const safeCols = Math.max(1, cols);
  const rows = Math.max(1, Math.ceil(totalSlots / safeCols));
  const rng = hashRecallSeed(seed);

  // 为所有槽位生成候选坐标，优先贪心最大化与已选槽位的欧氏距离
  const picked: number[] = [];
  const firstRow = rows >= 3 ? (rng % 2) : 0;
  const firstCol = Math.min(safeCols - 1, 1 + ((rng >>> 3) % Math.max(1, safeCols - 1)));
  picked.push(Math.min(totalSlots - 1, firstRow * safeCols + firstCol));

  while (picked.length < safeCount) {
    let bestSlot = -1;
    let bestScore = -1;
    for (let s = 0; s < totalSlots; s += 1) {
      if (picked.includes(s)) continue;
      const r = Math.floor(s / safeCols);
      const c = s % safeCols;
      let minDist = Infinity;
      for (const p of picked) {
        const pr = Math.floor(p / safeCols);
        const pc = p % safeCols;
        const d = Math.hypot(c - pc, (r - pr) * 1.45);
        if (d < minDist) minDist = d;
      }
      // 微小确定性扰动打破对称
      const jitter = ((hashRecallSeed(`${seed}:${s}`) % 100) / 1000);
      const score = minDist + jitter;
      if (score > bestScore) {
        bestScore = score;
        bestSlot = s;
      }
    }
    if (bestSlot < 0) break;
    picked.push(bestSlot);
  }

  // 按视觉阅读序（从左到右、从上到下）排序，确保 FLIP 飞入英雄排时轨迹不交叉打结
  picked.sort((a, b) => {
    const ca = a % safeCols;
    const cb = b % safeCols;
    return ca !== cb ? ca - cb : a - b;
  });
  return picked;
}

/**
 * 构建 12–18 格海选缩略图矩阵：真实命中项散布其间，真实背景项填满其余格位，绝不重复 ID。
 */
export function buildScanMosaic(opts: {
  matched: readonly MemoryRecallItem[];
  ambient: readonly MemoryRecallItem[];
  cols: number;
  rows: number;
  maxHero: number;
  seed: string;
  loading?: boolean;
}): {
  tiles: ScanTile[];
  heroItems: MemoryRecallItem[];
  effectiveCols: number;
} {
  const safeCols = Math.max(2, opts.cols);
  const capacity = Math.max(safeCols, safeCols * Math.max(1, opts.rows));
  const heroItems = opts.matched.slice(0, Math.max(1, opts.maxHero));
  const matchedIds = new Set(heroItems.map((m) => m.id));
  const extraMatched = opts.matched.slice(heroItems.length);
  const ambientPool: MemoryRecallItem[] = [];
  const seenAmbient = new Set<string>(matchedIds);

  for (const item of [...opts.ambient, ...extraMatched]) {
    if (!seenAmbient.has(item.id)) {
      seenAmbient.add(item.id);
      ambientPool.push(item);
    }
  }

  // 加载中若已有真实背景图则直接铺底；完全为空时用骨架格位撑起稳定高度（防止跳动）
  const availableTotal = heroItems.length + ambientPool.length;
  const totalSlots = opts.loading
    ? capacity
    : availableTotal === 0
      ? 0
      : Math.min(capacity, Math.max(heroItems.length, availableTotal));

  if (totalSlots === 0) {
    return { tiles: [], heroItems: [], effectiveCols: safeCols };
  }

  const effectiveCols = Math.min(safeCols, totalSlots);
  const spread = opts.loading
    ? []
    : pickSpreadSlots(totalSlots, effectiveCols, heroItems.length, opts.seed);
  const slotToRank = new Map<number, number>();
  spread.forEach((slotIdx, rank) => {
    slotToRank.set(slotIdx, rank);
  });

  const tiles: ScanTile[] = [];
  let ambCursor = 0;
  for (let i = 0; i < totalSlots; i += 1) {
    const col = i % effectiveCols;
    const row = Math.floor(i / effectiveCols);
    const rank = slotToRank.get(i);
    if (rank !== undefined && heroItems[rank]) {
      const item = heroItems[rank]!;
      tiles.push({
        key: `m-${item.id}`,
        item,
        matched: true,
        matchRank: rank,
        lockDelayMs: lockDelayForRank(rank),
        col,
        row,
      });
    } else {
      const amb = ambientPool[ambCursor] ?? null;
      ambCursor += 1;
      tiles.push({
        key: amb ? `a-${amb.id}-${i}` : `sk-${i}`,
        item: amb,
        matched: false,
        matchRank: -1,
        lockDelayMs: 0,
        col,
        row,
      });
    }
  }

  return { tiles, heroItems, effectiveCols };
}

/** 计算 GPU FLIP 起始偏移（fromRect → toRect），防御零宽高。 */
export function computeFlipDelta(
  from: { left: number; top: number; width: number; height: number },
  to: { left: number; top: number; width: number; height: number },
): FlipDelta {
  if (to.width <= 1 || to.height <= 1 || from.width <= 1 || from.height <= 1) {
    return { dx: 0, dy: 0, sx: 1, sy: 1 };
  }
  const dx = from.left + from.width / 2 - (to.left + to.width / 2);
  const dy = from.top + from.height / 2 - (to.top + to.height / 2);
  const sx = Math.max(0.25, Math.min(2.5, from.width / to.width));
  const sy = Math.max(0.25, Math.min(2.5, from.height / to.height));
  return { dx, dy, sx, sy };
}

/** 格式化分母对比副标题（例如「VS Code · Chrome · 4 / 12,480 帧」）。 */
export function formatRecallSubtitle(opts: {
  items: readonly MemoryRecallItem[];
  totalMatchedCount?: number;
  totalCorpusCount?: number;
  corpusUnitZh?: string;
  corpusUnitEn?: string;
  isZh: boolean;
}): string {
  const matchedCount = opts.totalMatchedCount ?? opts.items.length;
  const sources = Array.from(
    new Set(opts.items.map((it) => it.title.trim()).filter(Boolean)),
  ).slice(0, 3);
  const parts: string[] = [];
  if (sources.length > 0) parts.push(sources.join(' · '));
  if (opts.totalCorpusCount && opts.totalCorpusCount > 0) {
    const totalFmt = opts.totalCorpusCount.toLocaleString();
    parts.push(
      opts.isZh
        ? `${matchedCount} / ${totalFmt} ${opts.corpusUnitZh ?? '帧'}`
        : `${matchedCount} of ${totalFmt}${opts.corpusUnitEn ? ` ${opts.corpusUnitEn}` : ''}`,
    );
  }
  return parts.join(' · ');
}
