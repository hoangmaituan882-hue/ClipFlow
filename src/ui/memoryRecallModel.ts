// ClipFlow 全站通用「视觉记忆召回（MemoryRecallStage）」纯视图与真实检索编排模型。
// 遵循 motion-web + choreograph + apple-design + animation-performance：
// - 真实检索驱动的 5 拍物理编排：
//   scanning（真实流式跨历史截图连续向上卷动 + 实时时间游标与扫描计数 + 边扫边点亮发现线索）
//   → focusing（检索完成且命中图就绪后，按当前像素位置与初速度无断层减速刹停到真实落位矩阵）
//   → locking（水平发光光束逐列扫过，压暗非命中格 + 强调色锁框与四角白色取景框）
//   → clearing（背景格与取景框同步消融，命中卡无边框悬空）
//   → gathering → settled（GPU WAAPI FLIP 聚拢排成英雄行 + 结论标题/线索标注/底部行动胶囊级联）
// - 确定性空间散布与跨应用交错：让卷动胶片真实展现散落在不同日期、时段与应用中的历史截图

export type MemoryRecallPhase =
  | 'scanning'
  | 'focusing'
  | 'locking'
  | 'clearing'
  | 'gathering'
  | 'settled';

export interface MemoryRecallItem {
  id: string;
  thumbUrl?: string;
  title: string;
  subtitle?: string;
  timeLabel?: string;
  /** 跨日/时段紧凑标签（如 "今天 14:22" / "昨天 21:05" / "12-14 16:10"），用于胶片卷动时展现历史跨度 */
  dateLabel?: string;
  /** 后端真实提取的线索说明（如 "OCR：…弹簧物理…" / "窗口：MemoryRecallStage"） */
  matchClue?: string;
  badge?: string;
  starred?: boolean;
}

/** 由真实流式检索通道实时推送的检索进度快照 */
export interface MemoryRecallLiveProgress {
  /** 当前正在翻查的历史时间片标签（如 "今天 11:20–13:50" / "昨天 19:00–23:10"） */
  sliceLabel?: string;
  /** 当前已扫描完成的真实时间片序号（从 1 开始） */
  sliceIndex?: number;
  /** 本次真实划分的时间片总数 */
  sliceTotal?: number;
  /** 已真实扫描覆盖的历史帧数 */
  scannedCount: number;
  /** 本机总库帧数 */
  totalCount: number;
  /** 检索过程中从各历史时间片真实采样的截图池（随分片到达持续追加） */
  reelFrames: readonly MemoryRecallItem[];
  /** 检索过程中已实时发现的线索命中帧 */
  discoveredMatches: readonly MemoryRecallItem[];
  /** 按帧 ID 映射的真实线索文本 */
  clueMap?: Readonly<Record<string, string>>;
}

export interface ScanTile {
  key: string;
  item: MemoryRecallItem | null;
  matched: boolean;
  /** 命中项在精选行中的序号（0..k-1），非命中项为 -1 */
  matchRank: number;
  /** 锁框非均匀延迟（ms），随序递减形成自然波浪 */
  lockDelayMs: number;
  /** 水平扫描光束扫到该格所在列时的精确触发延迟（ms） */
  sweepDelayMs: number;
  col: number;
  row: number;
}

export interface ReelStripTile {
  key: string;
  item: MemoryRecallItem | null;
  /** 检索进行中已被识别为命中的线索帧 */
  isLiveClue: boolean;
  /** 右下角微小历史时间印记（跨日/时段分布感） */
  stampLabel?: string;
}

export interface ReelLeadTile {
  key: string;
  item: MemoryRecallItem | null;
}

export interface FlipDelta {
  dx: number;
  dy: number;
  sx: number;
  sy: number;
}

/** 非均匀有机锁框延迟阶梯（0 → 56 → 96 → 124 → 146 → 162ms，相邻步长递减） */
const LOCK_STAGGER_STEPS = [0, 56, 96, 124, 146, 162] as const;

/** 底部操作胶囊左→右有机递减级联延迟（ms） */
const ACTION_STAGGER_STEPS = [0, 42, 74, 98, 116, 130] as const;

export function lockDelayForRank(rank: number): number {
  if (rank <= 0) return 0;
  return LOCK_STAGGER_STEPS[Math.min(rank, LOCK_STAGGER_STEPS.length - 1)] ?? 162;
}

export function actionDelayForIndex(index: number): number {
  if (index <= 0) return 0;
  return ACTION_STAGGER_STEPS[Math.min(index, ACTION_STAGGER_STEPS.length - 1)] ?? 130;
}

/**
 * 格式化截帧的跨历史时间标签：今天仅显示 HH:MM，昨天显示「昨天 HH:MM」，更早显示「MM-DD HH:MM」。
 */
export function formatRecallDateLabel(tsMs: number, nowMs: number, isZh: boolean): string {
  const dt = new Date(tsMs);
  const now = new Date(nowMs);
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  const clock = `${hh}:${mm}`;

  const dtDay = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
  const nowDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const diffDays = Math.round((nowDay - dtDay) / 86_400_000);

  if (diffDays === 0) return clock;
  if (diffDays === 1) return isZh ? `昨天 ${clock}` : `Yday ${clock}`;
  const mon = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${mon}-${day} ${clock}`;
}

/**
 * 计算水平扫描光束（0 → sweepDurationMs 从左向右扫过）抵达指定列中心的毫秒数。
 */
export function sweepDelayForCell(
  col: number,
  row: number,
  effectiveCols: number,
  sweepDurationMs: number,
): number {
  const safeCols = Math.max(1, effectiveCols);
  const clampedCol = Math.max(0, Math.min(col, safeCols - 1));
  const colCenterRatio = (clampedCol + 0.45) / safeCols;
  const base = Math.round(colCenterRatio * Math.max(120, sweepDurationMs));
  return base + Math.max(0, row) * 18;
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
 * 为命中项挑选空间分散的槽位，避免相邻堆在一起，并按列从左到右排序以同步光束扫描与无交叉 FLIP。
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

  const picked: number[] = [];
  const firstRow = rows >= 3 ? rng % 2 : 0;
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
      const jitter = (hashRecallSeed(`${seed}:${s}`) % 100) / 1000;
      const score = minDist + jitter;
      if (score > bestScore) {
        bestScore = score;
        bestSlot = s;
      }
    }
    if (bestSlot < 0) break;
    picked.push(bestSlot);
  }

  picked.sort((a, b) => {
    const ca = a % safeCols;
    const cb = b % safeCols;
    return ca !== cb ? ca - cb : a - b;
  });
  return picked;
}

/**
 * 将分散在各历史时段、各应用的真实截图组织为连续无缝卷动的胶片行序列（每行 cols 格）。
 * - 优先使用真实流式分片推送的 `reelFrames`，并按应用交错排布，避免相邻两格画面雷同；
 * - 实时标记已发现的线索帧 `isLiveClue`，让用户在卷动寻找过程中直观看到线索闪现；
 * - 零图冷启动时返回平滑骨架行撑住稳定视口高度。
 */
export function buildConveyorReelRows(opts: {
  reelFrames: readonly MemoryRecallItem[];
  ambient: readonly MemoryRecallItem[];
  discoveredMatches: readonly MemoryRecallItem[];
  cols: number;
  minRows?: number;
  maxRows?: number;
  seed: string;
}): ReelStripTile[][] {
  const safeCols = Math.max(2, opts.cols);
  const minRows = Math.max(3, opts.minRows ?? 4);
  const maxRows = Math.max(minRows, opts.maxRows ?? 8);

  const discoveredIds = new Set(opts.discoveredMatches.map((m) => m.id));

  // 合并真实截图池（保持流式抵达的时间分布顺序并去重）
  const deduped: MemoryRecallItem[] = [];
  const seen = new Set<string>();
  const pushUnique = (list: readonly MemoryRecallItem[]) => {
    for (const item of list) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        deduped.push(item);
      }
    }
  };
  pushUnique(opts.reelFrames);
  pushUnique(opts.ambient);
  pushUnique(opts.discoveredMatches);

  // 按应用名轻量错开相邻格（贪心防连续同软件扎堆，同时大体保持历史先后脉络）
  const ordered: MemoryRecallItem[] = [];
  const remaining = [...deduped];
  let lastApp = '';
  while (remaining.length > 0) {
    let pickIdx = remaining.findIndex((it) => it.title !== lastApp);
    if (pickIdx < 0) pickIdx = 0;
    const picked = remaining.splice(pickIdx, 1)[0]!;
    ordered.push(picked);
    lastApp = picked.title;
  }

  const realRowCount =
    ordered.length > 0 ? Math.ceil(ordered.length / safeCols) : minRows;
  const rowCount = Math.max(minRows, Math.min(maxRows, realRowCount));
  const offset = ordered.length > 0 ? hashRecallSeed(`${opts.seed}:reel`) % ordered.length : 0;

  const rows: ReelStripTile[][] = [];
  for (let r = 0; r < rowCount; r += 1) {
    const row: ReelStripTile[] = [];
    for (let c = 0; c < safeCols; c += 1) {
      const idx = r * safeCols + c;
      let item: MemoryRecallItem | null = null;
      if (ordered.length > 0) {
        if (idx < ordered.length) {
          item = ordered[idx] ?? null;
        } else {
          // 仅在真实历史样本少于目标总格数时以互质步长轮转，避免纵向对齐重复
          const wrapIdx = (offset + idx * 5 + r * 2) % ordered.length;
          item = ordered[wrapIdx] ?? null;
        }
      }
      row.push({
        key: item ? `reel-${r}-${c}-${item.id}` : `reel-sk-${r}-${c}`,
        item,
        isLiveClue: item ? discoveredIds.has(item.id) : false,
        stampLabel: item?.dateLabel ?? item?.timeLabel,
      });
    }
    rows.push(row);
  }
  return rows;
}

/**
 * 在刹车瞬间从当前可见滚带中截取连续的尾部前导行（当前正在视口里的 3 行 + 额外减速滑行行），
 * 接在真实落位矩阵 `.mrs-mosaic` 正上方，实现零跳变、同方向、速度连续的平滑刹停。
 */
export function buildBrakingLeadRows(opts: {
  stripRows: readonly ReelStripTile[][];
  startRowIndex: number;
  brakeRows: number;
}): ReelStripTile[][] {
  const { stripRows, startRowIndex, brakeRows } = opts;
  if (stripRows.length === 0) return [];
  const totalRows = Math.max(3, 3 + Math.max(1, brakeRows));
  const len = stripRows.length;
  const out: ReelStripTile[][] = [];
  for (let i = 0; i < totalRows; i += 1) {
    const srcIdx = ((startRowIndex + i) % len + len) % len;
    const srcRow = stripRows[srcIdx]!;
    out.push(
      srcRow.map((cell, ci) => ({
        ...cell,
        key: `brake-${i}-${ci}-${cell.item?.id ?? 'sk'}`,
      })),
    );
  }
  return out;
}

/**
 * 构建前导缩略图带（兼容单测与静态降级场景）。
 */
export function buildReelLeadTiles(opts: {
  ambient: readonly MemoryRecallItem[];
  matched: readonly MemoryRecallItem[];
  cols: number;
  leadRows: number;
  seed: string;
}): ReelLeadTile[] {
  const count = Math.max(0, opts.cols * opts.leadRows);
  if (count === 0) return [];

  const matchedIds = new Set(opts.matched.map((m) => m.id));
  const pool: MemoryRecallItem[] = [];
  const seen = new Set<string>();
  for (const item of opts.ambient) {
    if (!item.thumbUrl || seen.has(item.id) || matchedIds.has(item.id)) continue;
    seen.add(item.id);
    pool.push(item);
  }
  if (pool.length === 0) {
    for (const item of opts.ambient) {
      if (!item.thumbUrl || seen.has(item.id)) continue;
      seen.add(item.id);
      pool.push(item);
    }
  }

  const offset = pool.length > 0 ? hashRecallSeed(`${opts.seed}:lead`) % pool.length : 0;
  const out: ReelLeadTile[] = [];
  for (let i = 0; i < count; i += 1) {
    const item =
      pool.length > 0
        ? (pool[(offset + i * 3 + Math.floor(i / Math.max(1, pool.length))) % pool.length] ?? null)
        : null;
    out.push({
      key: item ? `lead-${item.id}-${i}` : `lead-sk-${i}`,
      item,
    });
  }
  return out;
}

/**
 * 构建 12–18 格落位扫描矩阵：真实命中项散布其间，跨历史背景项填满其余格位，绝不重复 ID。
 */
export function buildScanMosaic(opts: {
  matched: readonly MemoryRecallItem[];
  ambient: readonly MemoryRecallItem[];
  cols: number;
  rows: number;
  maxHero: number;
  seed: string;
  loading?: boolean;
  sweepDurationMs?: number;
}): {
  tiles: ScanTile[];
  leadTiles: ReelLeadTile[];
  heroItems: MemoryRecallItem[];
  effectiveCols: number;
} {
  const safeCols = Math.max(2, opts.cols);
  const capacity = Math.max(safeCols, safeCols * Math.max(1, opts.rows));
  const sweepDurationMs = opts.sweepDurationMs ?? 560;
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

  const availableTotal = heroItems.length + ambientPool.length;
  const totalSlots = opts.loading
    ? capacity
    : availableTotal === 0
      ? 0
      : Math.min(capacity, Math.max(heroItems.length, availableTotal));

  if (totalSlots === 0) {
    return { tiles: [], leadTiles: [], heroItems: [], effectiveCols: safeCols };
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
    const sweepDelayMs = sweepDelayForCell(col, row, effectiveCols, sweepDurationMs);
    if (rank !== undefined && heroItems[rank]) {
      const item = heroItems[rank]!;
      tiles.push({
        key: `m-${item.id}`,
        item,
        matched: true,
        matchRank: rank,
        lockDelayMs: lockDelayForRank(rank),
        sweepDelayMs,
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
        sweepDelayMs,
        col,
        row,
      });
    }
  }

  const leadTiles = buildReelLeadTiles({
    ambient: ambientPool,
    matched: heroItems,
    cols: effectiveCols,
    leadRows: 2,
    seed: opts.seed,
  });

  return { tiles, leadTiles, heroItems, effectiveCols };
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
