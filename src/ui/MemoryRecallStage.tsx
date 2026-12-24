// ClipFlow 全站通用「视觉记忆召回（MemoryRecallStage）」动效组件：
// 真实检索驱动的 5 拍跨历史视觉寻找编排（纯 GPU 合成层 transform / opacity / 单层 blur）：
// - Beat 0（scanning）：实时接入后端跨历史分片流（liveProgress），将散落于不同日期/时段/应用的真实截图
//   组织为 rAF 无限无缝向上卷动胶片带；实时更新历史时间游标、已扫描帧数与边扫边发现的线索微光，直到真实检索完成
// - Beat 1（focusing）：真实检索完成且命中图解码就绪后，按当前像素位与速度 C¹ 连续减速刹停，无断层落位 6×3 / 4×3 矩阵
// - Beat 2（locking）：全高垂直发光扫描光束从左向右扫过，逐列压暗非命中格、点亮强调色锁框 + 四角白色取景框（┌ ┐ └ ┘）
// - Beat 2.5（clearing）：背景格、锁框、取景框与悬浮胶囊同步消融，命中卡无边框原地悬空
// - Beat 3→4（gathering → settled）：真实 DOMRect GPU WAAPI FLIP 将悬空命中卡聚拢放大排成英雄行，
//   展示真实日期/线索标注、结论标题 + 分母对比、级联底部行动胶囊与原地撤销条
//
// 适用范围：屏幕时间「问记忆」、灵动岛顶部「随手找记忆」、AI 助手证据召回。

import './memory-recall-stage.css';

import { Check, ExternalLink, Scan, Star, type LucideIcon } from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { useTranslation } from 'react-i18next';

import { prefersReducedMotion } from '@/lib/fluidSpring';

import {
  actionDelayForIndex,
  buildBrakingLeadRows,
  buildConveyorReelRows,
  buildScanMosaic,
  computeFlipDelta,
  formatRecallSubtitle,
  type MemoryRecallItem,
  type MemoryRecallLiveProgress,
  type MemoryRecallPhase,
  type ReelStripTile,
} from './memoryRecallModel';

export type { MemoryRecallItem, MemoryRecallLiveProgress, MemoryRecallPhase };

export interface MemoryRecallAction {
  id: string;
  label: string;
  icon?: LucideIcon;
  primary?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

export interface MemoryRecallStatusBanner {
  message: string;
  meta?: string;
  undoLabel?: string;
  onUndo?: () => void;
}

export interface MemoryRecallStageProps {
  /** 本次召回唯一键（每次新提问递增或变化，用于可打断地重启编排） */
  runKey: string;
  /** 是否仍在检索中（true 期间胶片带持续真实卷动，绝不提前截停） */
  loading: boolean;
  /** 命中的目标图片/画面列表 */
  items: readonly MemoryRecallItem[];
  /** 背景海选池（跨历史真实缩略图，可空） */
  ambientItems?: readonly MemoryRecallItem[];
  /** 真实流式检索进度（由 askMemoryStream 等推送：时间片游标、真实已扫计数、跨历史采样截图与实时线索） */
  liveProgress?: MemoryRecallLiveProgress | null;
  /** 匹配总数（默认 items.length） */
  totalMatchedCount?: number;
  /** 本机总库规模分母（如 12480，用于展示「4 / 12,480 帧」） */
  totalCorpusCount?: number;
  /** 语料单位（默认 帧 / frames） */
  corpusUnitZh?: string;
  corpusUnitEn?: string;
  /** 检索中提示文案 */
  scanningLabel?: string;
  /** 自定义结论主标题（未传时自动生成「找到 N 帧相关画面」） */
  headline?: string;
  /** 自定义副标题（未传时自动组合来源 + 分母） */
  subtitle?: string;
  /** 右上角直达原处按钮（如「在时间线查看」） */
  openOriginalLabel?: string;
  onOpenOriginal?: () => void;
  /** 点击任意命中卡片回调 */
  onSelectItem?: (item: MemoryRecallItem, index: number) => void;
  /** 底部原地快捷行动栏 */
  actions?: readonly MemoryRecallAction[];
  /** 原地完成反馈条（替代弹窗打断，支持 Undo） */
  statusBanner?: MemoryRecallStatusBanner | null;
  /** 紧凑模式（灵动岛 / AI 助手内嵌）或标准模式（问记忆弹窗） */
  size?: 'sm' | 'md';
  /** 表面主题：auto 跟随 ClipFlow 全局深浅色；dark 适配灵动岛暗色玻璃 */
  surface?: 'auto' | 'dark';
  /** 精选横排最大展示数（默认 4） */
  maxHero?: number;
  /** 是否跳过入场编排直接静息（用于历史对话消息与高频列表） */
  skipIntro?: boolean;
  /** 图像是否受防窥模糊控制（附加 `.st-sensitive`） */
  sensitive?: boolean;
  /** 未命中时的提示文案 */
  emptyMessage?: string;
}

/** 卡片 FLIP 飞入英雄排的有机递减交错延迟（ms） */
const FLIP_STAGGER_MS = [0, 38, 66, 86, 102, 114] as const;

/** 等待精选命中图解码就绪（设上限防损坏磁盘文件阻塞检索结束） */
function waitHeroImagesDecoded(urls: readonly string[], maxWaitMs: number): Promise<void> {
  const unique = Array.from(new Set(urls.filter(Boolean)));
  if (unique.length === 0 || typeof Image === 'undefined') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(done, maxWaitMs);
    const tasks = unique.map(
      (src) =>
        new Promise<void>((res) => {
          const img = new Image();
          img.decoding = 'async';
          img.onload = () => {
            if (typeof img.decode === 'function') {
              img.decode().then(res, res);
            } else {
              res();
            }
          };
          img.onerror = () => res();
          img.src = src;
        }),
    );
    void Promise.all(tasks).then(done);
  });
}

export function MemoryRecallStage({
  runKey,
  loading,
  items,
  ambientItems = [],
  liveProgress = null,
  totalMatchedCount,
  totalCorpusCount,
  corpusUnitZh = '帧',
  corpusUnitEn = 'frames',
  scanningLabel,
  headline,
  subtitle,
  openOriginalLabel,
  onOpenOriginal,
  onSelectItem,
  actions,
  statusBanner,
  size = 'md',
  surface = 'auto',
  maxHero = 4,
  skipIntro = false,
  sensitive = true,
  emptyMessage,
}: MemoryRecallStageProps) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');

  const cols = size === 'sm' ? 4 : 6;
  const rows = 3;
  const gapPx = size === 'sm' ? 5 : 6;
  const sweepDurationMs = size === 'sm' ? 450 : 560;
  const lockHoldMs = size === 'sm' ? 130 : 165;
  const clearDurationMs = size === 'sm' ? 165 : 200;
  const gatherDurationMs = size === 'sm' ? 470 : 530;

  const [phase, setPhase] = useState<MemoryRecallPhase>(() => {
    if (skipIntro || prefersReducedMotion()) return loading ? 'scanning' : 'settled';
    return loading ? 'scanning' : 'focusing';
  });
  const [lockedVisibleCount, setLockedVisibleCount] = useState(0);
  const [brakingLeadRows, setBrakingLeadRows] = useState<ReelStripTile[][] | null>(null);
  const [rollingCursorLabel, setRollingCursorLabel] = useState<string | null>(null);

  const reelTrackRef = useRef<HTMLDivElement | null>(null);
  const landingGridRef = useRef<HTMLDivElement | null>(null);
  const mosaicTileRefs = useRef<Map<string, HTMLElement>>(new Map());
  const heroCardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const capturedRectsRef = useRef<Map<string, DOMRect>>(new Map());
  const activeAnimsRef = useRef<Animation[]>([]);
  const prevRunKeyRef = useRef<string>(runKey);
  const scanStartedAtRef = useRef<number>(
    typeof performance !== 'undefined' ? performance.now() : Date.now(),
  );

  // rAF 连续滚带物理状态（全程仅操作单个 GPU 合成层 transform/opacity，零 React 每帧重渲、零同步布局回流）
  const physicsRef = useRef({
    yPx: 0,
    rowStridePx: 68,
    velocityPxPerSec: 0,
    motionDip: 0,
    prefixRowCount: 0,
    stripCount: 0,
    initialized: false,
  });
  const brakeStartRef = useRef<{
    y0: number;
    v0: number;
    dip0: number;
    durationMs: number;
  } | null>(null);
  const lastCursorLabelRef = useRef<string | null>(null);

  // 将实时流式采样帧并入背景池，使落位矩阵也体现真实跨历史分布
  const mergedAmbient = useMemo(() => {
    const liveFrames = liveProgress?.reelFrames ?? [];
    if (liveFrames.length === 0) return ambientItems;
    const out: MemoryRecallItem[] = [];
    const seen = new Set<string>();
    for (const f of [...ambientItems, ...liveFrames]) {
      if (!seen.has(f.id)) {
        seen.add(f.id);
        out.push(f);
      }
    }
    return out;
  }, [ambientItems, liveProgress?.reelFrames]);

  const mosaic = useMemo(
    () =>
      buildScanMosaic({
        matched: items,
        ambient: mergedAmbient,
        cols,
        rows,
        maxHero,
        seed: runKey,
        loading,
        sweepDurationMs,
      }),
    [cols, items, loading, maxHero, mergedAmbient, rows, runKey, sweepDurationMs],
  );

  const stripRows = useMemo(
    () =>
      buildConveyorReelRows({
        reelFrames: liveProgress?.reelFrames ?? [],
        ambient: mergedAmbient,
        discoveredMatches: liveProgress?.discoveredMatches ?? [],
        cols: mosaic.effectiveCols,
        minRows: 4,
        maxRows: 8,
        seed: runKey,
      }),
    [liveProgress?.discoveredMatches, liveProgress?.reelFrames, mergedAmbient, mosaic.effectiveCols, runKey],
  );

  // scanning 期间无限无缝卷带：[...stripRows, ...stripRows.slice(0, 3)]（底部 3 行镜像顶部 3 行实现零跳变循环）
  const scanBeltRows = useMemo(() => {
    if (stripRows.length === 0) return [];
    const wrap = stripRows.slice(0, Math.min(3, stripRows.length)).map((row, rIdx) =>
      row.map((cell, cIdx) => ({
        ...cell,
        key: `wrap-${rIdx}-${cIdx}-${cell.item?.id ?? 'sk'}`,
      })),
    );
    return [...stripRows, ...wrap];
  }, [stripRows]);

  const hasRealReelThumbs = useMemo(
    () =>
      stripRows.some((row) => row.some((cell) => Boolean(cell.item?.thumbUrl))) ||
      mosaic.tiles.some((t) => Boolean(t.item?.thumbUrl)),
    [mosaic.tiles, stripRows],
  );

  const stripRowsRef = useRef(stripRows);
  stripRowsRef.current = stripRows;

  const cancelAnims = () => {
    for (const anim of activeAnimsRef.current) {
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
    activeAnimsRef.current = [];
  };

  // runKey 变更（新一轮搜索）：立即打断旧动画与旧物理态，干净重置
  useEffect(() => {
    if (prevRunKeyRef.current === runKey) return;
    prevRunKeyRef.current = runKey;
    cancelAnims();
    capturedRectsRef.current.clear();
    brakeStartRef.current = null;
    physicsRef.current.initialized = false;
    physicsRef.current.velocityPxPerSec = 0;
    physicsRef.current.motionDip = 0;
    lastCursorLabelRef.current = null;
    scanStartedAtRef.current = typeof performance !== 'undefined' ? performance.now() : Date.now();
    setLockedVisibleCount(0);
    setBrakingLeadRows(null);
    setRollingCursorLabel(null);
    if (skipIntro || prefersReducedMotion()) {
      setPhase(loading ? 'scanning' : 'settled');
    } else {
      setPhase(loading ? 'scanning' : 'focusing');
    }
  }, [loading, runKey, skipIntro]);

  useEffect(() => () => cancelAnims(), []);

  // ── rAF 连续向上卷动物理循环（Beat 0 scanning：只要真实检索仍在进行中，就持续平稳滚动历史截图） ──
  useEffect(() => {
    if (phase !== 'scanning' || skipIntro || prefersReducedMotion()) return undefined;
    const track = reelTrackRef.current;
    const grid = landingGridRef.current;
    if (!track || !grid || scanBeltRows.length === 0) return undefined;

    const measureStride = () => {
      const gridH = grid.offsetHeight;
      if (gridH > 24) return (gridH + gapPx) / rows;
      return size === 'sm' ? 54 : 68;
    };

    let cachedStride = measureStride();
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            cachedStride = measureStride();
            physicsRef.current.rowStridePx = cachedStride;
          })
        : null;
    ro?.observe(grid);

    const S = cachedStride;
    const K = Math.max(1, stripRows.length);
    const P = scanBeltRows.length;
    const phys = physicsRef.current;
    const minLoopY = Math.max(0, (P - K) * S);
    const maxLoopY = P * S;
    if (!phys.initialized) {
      phys.yPx = maxLoopY;
      phys.initialized = true;
    } else if (phys.prefixRowCount !== P && phys.prefixRowCount > 0) {
      // 新分片追加更多历史行时保持当前可见像素位置（consumedPx）严格不变，绝不发生画面跳行
      const oldConsumed = Math.max(0, phys.prefixRowCount * phys.rowStridePx - phys.yPx);
      let nextY = P * S - oldConsumed;
      const loopSpan = K * S;
      if (loopSpan > 1) {
        while (nextY <= minLoopY) nextY += loopSpan;
        while (nextY > maxLoopY) nextY -= loopSpan;
      }
      phys.yPx = nextY;
    } else if (phys.yPx < minLoopY || phys.yPx > maxLoopY) {
      phys.yPx = maxLoopY;
    }
    phys.rowStridePx = S;
    phys.prefixRowCount = P;
    phys.stripCount = K;

    const cruiseVel = S * (size === 'sm' ? 3.5 : 3.9); // 约 3.5–3.9 行/秒，既流畅又可辨认画面与日期
    const maxDip = 0.14;
    let rafId = 0;
    let lastTs = performance.now();
    let lastCursorUpdateMs = 0;

    const tick = (now: number) => {
      const dt = Math.min(0.048, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;

      const curStride = cachedStride;
      phys.rowStridePx = curStride;
      const loopSpan = K * curStride;
      const floorY = Math.max(0, (P - K) * curStride);

      // 丝滑提速至巡航速度，避免突然弹跳
      phys.velocityPxPerSec += (cruiseVel - phys.velocityPxPerSec) * Math.min(1, dt * 11);
      phys.yPx -= phys.velocityPxPerSec * dt;
      if (loopSpan > 1) {
        while (phys.yPx <= floorY) {
          phys.yPx += loopSpan;
        }
      }

      const speedRatio = Math.min(1, phys.velocityPxPerSec / Math.max(1, cruiseVel));
      phys.motionDip = speedRatio * maxDip;

      track.style.transform = `translate3d(0, ${phys.yPx.toFixed(2)}px, 0)`;
      track.style.opacity = (1 - phys.motionDip).toFixed(3);

      // 从当前正在视口中央掠过的真实行提取历史时间印记（变化时且至多 4Hz 更新，避免高频 setState）
      const consumedRows = Math.floor(Math.max(0, P * curStride - phys.yPx) / Math.max(1, curStride));
      const midRowIdx = (consumedRows + 1) % K;
      const midRow = stripRowsRef.current[midRowIdx];
      const nextStamp = midRow?.find((c) => Boolean(c.stampLabel))?.stampLabel ?? null;
      if (nextStamp && nextStamp !== lastCursorLabelRef.current && now - lastCursorUpdateMs >= 250) {
        lastCursorUpdateMs = now;
        lastCursorLabelRef.current = nextStamp;
        setRollingCursorLabel(nextStamp);
      }

      rafId = window.requestAnimationFrame(tick);
    };

    track.style.transform = `translate3d(0, ${phys.yPx.toFixed(2)}px, 0)`;
    rafId = window.requestAnimationFrame(tick);

    return () => {
      window.cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [gapPx, phase, rows, scanBeltRows.length, size, skipIntro, stripRows.length]);

  // ── 真实检索完成门禁（scanning → focusing / settled）：等待后端结束 + 命中图解码就绪后无断层切入刹停 ──
  useEffect(() => {
    if (skipIntro || prefersReducedMotion()) {
      setPhase(loading ? 'scanning' : 'settled');
      return undefined;
    }

    if (loading) {
      if (phase !== 'scanning') {
        setBrakingLeadRows(null);
        setLockedVisibleCount(0);
        setPhase('scanning');
      }
      return undefined;
    }

    if (phase !== 'scanning') return undefined;

    let cancelled = false;
    const now = performance.now();
    const elapsed = now - scanStartedAtRef.current;

    // 若本机无匹配结果：检索已真正结束，短暂平稳收束后如实展示空态（绝不演空扫描光束）
    if (mosaic.heroItems.length === 0) {
      const waitMs = hasRealReelThumbs && elapsed < 180 ? 180 - elapsed : 0;
      const t = window.setTimeout(() => {
        if (!cancelled) {
          setBrakingLeadRows(null);
          setPhase('settled');
        }
      }, waitMs);
      return () => {
        cancelled = true;
        window.clearTimeout(t);
      };
    }

    // 图库总帧数本身 <= 命中帧数（没有多余背景帧可滚动海选），直接静息展示
    if (mosaic.tiles.length <= mosaic.heroItems.length) {
      setBrakingLeadRows(null);
      setPhase('settled');
      return undefined;
    }

    // 有真实跨历史背景帧：等待命中图真实解码就绪（上限 240ms）且保证至少看清一次真实胶片滑过
    const heroUrls = mosaic.heroItems.map((it) => it.thumbUrl ?? '').filter(Boolean);
    const minCruiseMs = hasRealReelThumbs ? (size === 'sm' ? 200 : 250) : 40;
    const remainingCruise = Math.max(0, minCruiseMs - elapsed);

    void Promise.all([
      waitHeroImagesDecoded(heroUrls, 240),
      remainingCruise > 0
        ? new Promise<void>((res) => {
            window.setTimeout(res, remainingCruise);
          })
        : Promise.resolve(),
    ]).then(() => {
      if (cancelled) return;
      const phys = physicsRef.current;
      const curStrip = stripRowsRef.current;
      const S = Math.max(24, phys.rowStridePx);
      const brakeRows = size === 'sm' ? 1 : 2;

      const consumedPx = phys.initialized
        ? Math.max(0, phys.prefixRowCount * S - phys.yPx)
        : 0;
      const startRowIndex = Math.floor(consumedPx / S);
      const fracPx = phys.initialized ? consumedPx - startRowIndex * S : 0;

      const lead = buildBrakingLeadRows({
        stripRows: curStrip,
        startRowIndex,
        brakeRows,
      });

      const y0 = Math.max(S, lead.length * S - fracPx);
      const v0 = Math.max(phys.velocityPxPerSec, S * (size === 'sm' ? 3.2 : 3.6));
      const idealDur = (3 * y0) / Math.max(1, v0) * 1000;
      const durationMs = Math.max(
        size === 'sm' ? 320 : 380,
        Math.min(size === 'sm' ? 480 : 560, Math.round(idealDur)),
      );

      brakeStartRef.current = {
        y0,
        v0,
        dip0: Math.max(phys.motionDip, 0.12),
        durationMs,
      };
      setBrakingLeadRows(lead);
      setPhase('focusing');
    });

    return () => {
      cancelled = true;
    };
  }, [hasRealReelThumbs, loading, mosaic.heroItems, mosaic.tiles.length, phase, size, skipIntro]);

  // ── Beat 1（focusing）：C¹ 连续三次缓出刹停，将真实落位矩阵平稳滑入视口并去模糊定格 ──
  useLayoutEffect(() => {
    if (phase !== 'focusing' || skipIntro || prefersReducedMotion()) return undefined;
    const track = reelTrackRef.current;
    const grid = landingGridRef.current;
    if (!track || !grid) return undefined;

    if (mosaic.heroItems.length === 0 || mosaic.tiles.length <= mosaic.heroItems.length) {
      setPhase('settled');
      return undefined;
    }

    const gridH = grid.offsetHeight;
    const S = gridH > 24 ? (gridH + gapPx) / rows : size === 'sm' ? 54 : 68;

    // 若外部直接以 loading=false 挂载（如 AI 助手刚收到证据），先同步挂载前导带再于下一拍启动刹停，零闪白帧
    if (!brakingLeadRows || brakingLeadRows.length === 0) {
      const lead = buildBrakingLeadRows({
        stripRows: stripRowsRef.current,
        startRowIndex: 0,
        brakeRows: size === 'sm' ? 1 : 2,
      });
      if (lead.length === 0) {
        track.style.transform = '';
        track.style.opacity = '';
        setPhase('locking');
        return undefined;
      }
      setBrakingLeadRows(lead);
      return undefined;
    }

    const brake = brakeStartRef.current ?? {
      y0: Math.max(S * 2.4, brakingLeadRows.length * S * 0.72),
      v0: S * 3.4,
      dip0: 0.14,
      durationMs: size === 'sm' ? 340 : 420,
    };

    // 首帧同步落到精确起始像素，避免换 DOM 时闪一下
    track.style.transform = `translate3d(0, ${brake.y0.toFixed(2)}px, 0)`;
    track.style.opacity = (1 - brake.dip0).toFixed(3);

    let rafId = 0;
    const started = performance.now();

    const step = (now: number) => {
      const u = Math.min(1, (now - started) / Math.max(120, brake.durationMs));
      const inv = 1 - u;
      // 三次缓出：y(0)=y0, y'(0)=-3*y0/T≈-v0, y(1)=0, y'(1)=0, y''(1)=0
      const y = brake.y0 * inv * inv * inv;
      const dip = brake.dip0 * Math.pow(inv, 2.4);

      if (u < 1) {
        track.style.transform = `translate3d(0, ${y.toFixed(2)}px, 0)`;
        track.style.opacity = dip > 0.004 ? (1 - dip).toFixed(3) : '1';
        rafId = window.requestAnimationFrame(step);
      } else {
        track.style.transform = '';
        track.style.opacity = '';
        brakeStartRef.current = null;
        setBrakingLeadRows(null);
        setLockedVisibleCount(0);
        setPhase('locking');
      }
    };

    rafId = window.requestAnimationFrame(step);

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [brakingLeadRows, gapPx, mosaic.heroItems.length, mosaic.tiles.length, phase, rows, size, skipIntro]);

  // ── Beat 2（locking）→ Beat 2.5（clearing）→ Beat 3→4（gathering → settled）状态机 ──
  useEffect(() => {
    if (skipIntro || prefersReducedMotion()) {
      setPhase(loading ? 'scanning' : 'settled');
      return undefined;
    }
    if (loading || phase === 'scanning' || phase === 'focusing' || phase === 'settled') {
      return undefined;
    }
    if (mosaic.heroItems.length === 0) {
      setPhase('settled');
      return undefined;
    }

    const timers: number[] = [];

    if (phase === 'locking') {
      const matchedTiles = mosaic.tiles
        .filter((tile) => tile.matched)
        .sort((a, b) => a.sweepDelayMs - b.sweepDelayMs);
      matchedTiles.forEach((tile, idx) => {
        const t = window.setTimeout(() => {
          setLockedVisibleCount(idx + 1);
        }, tile.sweepDelayMs);
        timers.push(t);
      });

      const tClear = window.setTimeout(() => {
        setPhase('clearing');
      }, sweepDurationMs + lockHoldMs);
      timers.push(tClear);
    } else if (phase === 'clearing') {
      const tGather = window.setTimeout(() => {
        // 切换 DOM 前同步采集每个悬空命中卡的精确屏幕矩形（FLIP First）
        const rects = new Map<string, DOMRect>();
        for (const hero of mosaic.heroItems) {
          const el = mosaicTileRefs.current.get(hero.id);
          if (el) rects.set(hero.id, el.getBoundingClientRect());
        }
        capturedRectsRef.current = rects;
        setPhase('gathering');
      }, clearDurationMs);
      timers.push(tGather);
    } else if (phase === 'gathering') {
      const tSettle = window.setTimeout(() => {
        setPhase('settled');
      }, gatherDurationMs);
      timers.push(tSettle);
    }

    return () => {
      for (const id of timers) window.clearTimeout(id);
    };
  }, [
    clearDurationMs,
    gatherDurationMs,
    loading,
    lockHoldMs,
    mosaic.heroItems,
    mosaic.tiles,
    phase,
    skipIntro,
    sweepDurationMs,
  ]);

  // ── Beat 3 GPU FLIP 聚拢飞行（Last → Invert → Play，纯合成层 transform / opacity） ──
  useLayoutEffect(() => {
    if (phase !== 'gathering' || prefersReducedMotion()) return;
    cancelAnims();
    const fromRects = capturedRectsRef.current;
    if (fromRects.size === 0) return;

    const anims: Animation[] = [];
    mosaic.heroItems.forEach((item, rank) => {
      const el = heroCardRefs.current.get(item.id);
      const fromRect = fromRects.get(item.id);
      if (!el || !fromRect || typeof el.animate !== 'function') return;
      const toRect = el.getBoundingClientRect();
      const delta = computeFlipDelta(fromRect, toRect);
      const delay = FLIP_STAGGER_MS[Math.min(rank, FLIP_STAGGER_MS.length - 1)] ?? 0;
      const anim = el.animate(
        [
          {
            transform: `translate3d(${delta.dx}px, ${delta.dy}px, 0) scale(${delta.sx}, ${delta.sy})`,
            opacity: 0.94,
          },
          {
            transform: 'translate3d(0, 0, 0) scale(1, 1)',
            opacity: 1,
          },
        ],
        {
          duration: size === 'sm' ? 370 : 430,
          delay,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'backwards',
        },
      );
      anims.push(anim);
    });
    activeAnimsRef.current = anims;
    capturedRectsRef.current.clear();
  }, [mosaic.heroItems, phase, size]);

  const effectiveMatchedTotal = totalMatchedCount ?? items.length;
  const effectiveCorpusTotal = totalCorpusCount ?? liveProgress?.totalCount;

  const resolvedHeadline =
    headline ??
    (isZh
      ? `找到 ${effectiveMatchedTotal} 帧相关画面`
      : `Found ${effectiveMatchedTotal} matching ${effectiveMatchedTotal === 1 ? 'frame' : 'frames'}`);

  const resolvedSubtitle =
    subtitle ??
    formatRecallSubtitle({
      items: mosaic.heroItems,
      totalMatchedCount: effectiveMatchedTotal,
      totalCorpusCount: effectiveCorpusTotal,
      corpusUnitZh,
      corpusUnitEn,
      isZh,
    });

  const liveScanned = liveProgress?.scannedCount ?? 0;
  const liveTotal = liveProgress?.totalCount ?? totalCorpusCount ?? 0;
  const liveFoundCount = liveProgress?.discoveredMatches.length ?? 0;

  const scanText =
    scanningLabel ??
    (liveTotal > 0 && liveScanned > 0
      ? isZh
        ? `正在翻查历史截图 ${liveScanned.toLocaleString()} / ${liveTotal.toLocaleString()} ${corpusUnitZh}…`
        : `Scanning ${liveScanned.toLocaleString()} / ${liveTotal.toLocaleString()} ${corpusUnitEn}…`
      : liveTotal > 0
        ? isZh
          ? `正在翻查 ${liveTotal.toLocaleString()} ${corpusUnitZh}历史记忆…`
          : `Looking through ${liveTotal.toLocaleString()} ${corpusUnitEn}…`
        : isZh
          ? '正在检索本机历史截图线索…'
          : 'Searching local screen history…');

  const timeCursorText =
    phase === 'scanning' || phase === 'focusing'
      ? liveProgress?.sliceLabel || rollingCursorLabel || null
      : null;

  const hudText =
    phase === 'locking' || phase === 'clearing'
      ? lockedVisibleCount > 0
        ? isZh
          ? `命中 ${lockedVisibleCount} 帧`
          : `${lockedVisibleCount} ${lockedVisibleCount === 1 ? 'match' : 'matches'}`
        : isZh
          ? '正在锁定线索'
          : 'Locking clues'
      : liveFoundCount > 0 && liveTotal > 0
        ? isZh
          ? `线索 ${liveFoundCount} · ${liveScanned.toLocaleString()}/${liveTotal.toLocaleString()}`
          : `${liveFoundCount} clues · ${liveScanned.toLocaleString()}/${liveTotal.toLocaleString()}`
        : liveScanned > 0 && liveTotal > 0
          ? isZh
            ? `已扫 ${liveScanned.toLocaleString()} / ${liveTotal.toLocaleString()}`
            : `${liveScanned.toLocaleString()} / ${liveTotal.toLocaleString()}`
          : effectiveCorpusTotal && effectiveCorpusTotal > 0
            ? isZh
              ? `翻查 ${effectiveCorpusTotal.toLocaleString()} ${corpusUnitZh}`
              : `${effectiveCorpusTotal.toLocaleString()} ${corpusUnitEn}`
            : isZh
              ? '翻查记忆中'
              : 'Scanning';

  const isMosaicVisible =
    phase === 'scanning' || phase === 'focusing' || phase === 'locking' || phase === 'clearing';
  const activeBeltRows =
    phase === 'scanning'
      ? scanBeltRows
      : phase === 'focusing'
        ? brakingLeadRows ?? []
        : [];
  const heroCols = Math.max(1, Math.min(mosaic.heroItems.length, maxHero));
  const stageTimingVars = {
    '--mrs-cols': mosaic.effectiveCols,
    '--mrs-sweep-dur': `${sweepDurationMs}ms`,
    '--mrs-clear-dur': `${clearDurationMs}ms`,
  } as CSSProperties;

  return (
    <div className="mrs-root" data-size={size} data-surface={surface} data-phase={phase}>
      {isMosaicVisible ? (
        <div className="mrs-scan-stage" style={stageTimingVars}>
          {/* Beat 0 冷启动（首片真实截帧尚未抵达前）：展示流光检索提示行 */}
          {phase === 'scanning' && !hasRealReelThumbs && (
            <div className="mrs-shimmer-line">
              <span className="mrs-shimmer-text cn-numeric">{scanText}</span>
            </div>
          )}

          <div
            className={`mrs-mosaic-viewport is-${phase}`}
            aria-busy={phase === 'scanning' || phase === 'focusing' || phase === 'locking'}
          >
            <div ref={reelTrackRef} className={`mrs-reel-track is-${phase}`}>
              {/* 真实跨历史连续卷动胶片带（绝对定位在落位矩阵正上方，绝不改变视口高度） */}
              {(phase === 'scanning' || phase === 'focusing') && activeBeltRows.length > 0 && (
                <div className="mrs-reel-belt" aria-hidden="true">
                  {activeBeltRows.map((row, rIdx) => (
                    <div key={`r-${rIdx}`} className="mrs-reel-row">
                      {row.map((cell) => (
                        <div
                          key={cell.key}
                          className={`mrs-mosaic-tile is-ambient${cell.isLiveClue ? ' is-live-clue' : ''}`}
                        >
                          {cell.item?.thumbUrl ? (
                            <img
                              src={cell.item.thumbUrl}
                              alt=""
                              decoding="async"
                              className={sensitive ? 'st-sensitive' : undefined}
                            />
                          ) : (
                            <div className="mrs-mosaic-tile__shimmer" />
                          )}
                          {cell.isLiveClue && <span className="mrs-tile-clue-ring" />}
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              )}

              {/* 落位 6×3 / 4×3 矩阵（天然决定视口高度，并在卷动阶段预加载/解码命中截图） */}
              <div ref={landingGridRef} className={`mrs-mosaic is-${phase}`}>
                {mosaic.tiles.map((tile) => {
                  const cls = `mrs-mosaic-tile${tile.matched ? ' is-matched' : ' is-ambient'}`;
                  const tileStyle = {
                    '--mrs-sweep-delay': `${tile.sweepDelayMs}ms`,
                  } as CSSProperties;

                  if (tile.matched && tile.item) {
                    const matchedItem = tile.item;
                    return (
                      <button
                        key={tile.key}
                        ref={(el) => {
                          if (el) mosaicTileRefs.current.set(matchedItem.id, el);
                          else mosaicTileRefs.current.delete(matchedItem.id);
                        }}
                        type="button"
                        className={cls}
                        style={tileStyle}
                        aria-label={`${matchedItem.title} ${matchedItem.dateLabel ?? matchedItem.timeLabel ?? ''}`.trim()}
                        onClick={() => onSelectItem?.(matchedItem, tile.matchRank)}
                      >
                        {matchedItem.thumbUrl ? (
                          <img
                            src={matchedItem.thumbUrl}
                            alt=""
                            decoding="async"
                            className={sensitive ? 'st-sensitive' : undefined}
                          />
                        ) : (
                          <div className="mrs-mosaic-tile__shimmer" />
                        )}
                        <span className="mrs-mosaic-tile__lock" aria-hidden="true" />
                        <svg
                          className="mrs-reticle"
                          viewBox="0 0 44 44"
                          fill="none"
                          aria-hidden="true"
                        >
                          <path d="M13 3H6a3 3 0 0 0-3 3v7M31 3h7a3 3 0 0 1 3 3v7M3 31v7a3 3 0 0 0 3 3h7M41 31v7a3 3 0 0 1-3 3h-7" />
                        </svg>
                      </button>
                    );
                  }

                  return (
                    <div key={tile.key} className={cls} style={tileStyle} aria-hidden="true">
                      {tile.item?.thumbUrl ? (
                        <img
                          src={tile.item.thumbUrl}
                          alt=""
                          decoding="async"
                          className={sensitive ? 'st-sensitive' : undefined}
                        />
                      ) : (
                        <div className="mrs-mosaic-tile__shimmer" />
                      )}
                      <span className="mrs-mosaic-tile__veil" />
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Beat 2 水平发光扫描光束（纯 GPU translate3d，前沿精确同步每列命中与压暗） */}
            {phase === 'locking' && (
              <div className="mrs-scan-beam" aria-hidden="true">
                <div className="mrs-scan-beam__sweep" />
              </div>
            )}

            {/* 左上角真实历史时间片游标胶囊（仅滚动翻查期显现，呈现从今天一路回溯到历史各天的搜索轨迹） */}
            {timeCursorText && (hasRealReelThumbs || phase !== 'scanning') && (
              <div className="mrs-time-hud" aria-hidden="true">
                <span className="mrs-time-hud__dot" />
                <span className="mrs-time-hud__txt cn-numeric">{timeCursorText}</span>
              </div>
            )}

            {/* 右上角悬浮毛玻璃进度/命中计数胶囊 */}
            {(hasRealReelThumbs || phase !== 'scanning') && (
              <div
                className={`mrs-float-hud${lockedVisibleCount > 0 || liveFoundCount > 0 ? ' has-matches' : ''}${phase === 'clearing' ? ' is-exiting' : ''}`}
                aria-live="polite"
              >
                <Scan size={11.5} strokeWidth={2.1} className="mrs-float-hud__icon" aria-hidden="true" />
                <span
                  key={`${phase}-${phase === 'locking' ? lockedVisibleCount : liveFoundCount}`}
                  className="mrs-float-hud__txt cn-numeric"
                >
                  {hudText}
                </span>
              </div>
            )}
          </div>
        </div>
      ) : mosaic.heroItems.length === 0 ? (
        <div className="mrs-empty">
          {emptyMessage ??
            (effectiveCorpusTotal && effectiveCorpusTotal > 0
              ? isZh
                ? `在 ${effectiveCorpusTotal.toLocaleString()} ${corpusUnitZh}记忆中未找到直接匹配，换个简短关键词试试。`
                : `No direct match across ${effectiveCorpusTotal.toLocaleString()} ${corpusUnitEn}. Try a shorter keyword.`
              : isZh
                ? '暂无匹配的视觉记忆画面。'
                : 'No matching visual memories found.')}
        </div>
      ) : (
        <>
          <div className={`mrs-settled-head${phase === 'gathering' ? ' is-entering' : ''}`}>
            <div className="mrs-settled-title">
              <strong className="cn-truncate">{resolvedHeadline}</strong>
              {resolvedSubtitle && <span className="cn-truncate cn-numeric">{resolvedSubtitle}</span>}
            </div>
            {onOpenOriginal && (
              <button type="button" className="mrs-open-btn" onClick={onOpenOriginal}>
                <ExternalLink size={11.5} strokeWidth={1.8} />
                <span>{openOriginalLabel ?? (isZh ? '在时间线查看' : 'Open Timeline')}</span>
              </button>
            )}
          </div>

          <div
            className="mrs-hero-row"
            data-count={heroCols}
            style={{ '--mrs-hero-cols': heroCols } as CSSProperties}
          >
            {mosaic.heroItems.map((item, idx) => {
              const clue = item.matchClue ?? liveProgress?.clueMap?.[item.id];
              const whenLabel = item.dateLabel ?? item.timeLabel;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    if (el) heroCardRefs.current.set(item.id, el);
                    else heroCardRefs.current.delete(item.id);
                  }}
                  type="button"
                  className="mrs-hero-card"
                  style={{ '--mrs-z': mosaic.heroItems.length - idx } as CSSProperties}
                  title={clue || `${item.title} ${whenLabel ?? ''}`.trim()}
                  aria-label={`${item.title} ${whenLabel ?? ''} ${clue ?? ''}`.trim()}
                  onClick={() => onSelectItem?.(item, idx)}
                >
                  <div className="mrs-hero-card__media">
                    {item.thumbUrl ? (
                      <img
                        src={item.thumbUrl}
                        alt=""
                        decoding="async"
                        className={sensitive ? 'st-sensitive' : undefined}
                      />
                    ) : (
                      <div className="mrs-mosaic-tile__shimmer" />
                    )}
                    {item.starred && (
                      <span className="mrs-hero-card__star" aria-hidden="true">
                        <Star size={10} fill="currentColor" />
                      </span>
                    )}
                    <div className="mrs-hero-card__cap">
                      <div className="mrs-hero-card__cap-top">
                        <strong className={sensitive ? 'st-sensitive' : undefined}>{item.title}</strong>
                        {whenLabel && <span className="cn-numeric">{whenLabel}</span>}
                      </div>
                      {size === 'md' && clue && (
                        <div className={`mrs-hero-card__clue cn-truncate${sensitive ? ' st-sensitive' : ''}`}>
                          {clue}
                        </div>
                      )}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          {statusBanner ? (
            <div className="mrs-banner" role="status">
              <div className="mrs-banner__left">
                <span className="mrs-banner__check" aria-hidden="true">
                  <Check size={11} strokeWidth={2.8} />
                </span>
                <div className="mrs-banner__txt">
                  <strong className="cn-truncate">{statusBanner.message}</strong>
                  {statusBanner.meta && <span className="cn-truncate">{statusBanner.meta}</span>}
                </div>
              </div>
              {statusBanner.onUndo && (
                <button type="button" className="mrs-banner__undo" onClick={statusBanner.onUndo}>
                  {statusBanner.undoLabel ?? (isZh ? '撤销' : 'Undo')}
                </button>
              )}
            </div>
          ) : (
            actions &&
            actions.length > 0 && (
              <div className={`mrs-actions${phase === 'gathering' ? ' is-entering' : ''}`}>
                {actions.map((act, idx) => {
                  const IconComp = act.icon;
                  return (
                    <button
                      key={act.id}
                      type="button"
                      disabled={act.disabled}
                      className={`mrs-act-btn${act.primary ? ' is-primary' : ''}`}
                      style={
                        phase === 'gathering'
                          ? ({ '--mrs-act-delay': `${190 + actionDelayForIndex(idx)}ms` } as CSSProperties)
                          : undefined
                      }
                      onClick={act.onClick}
                    >
                      {IconComp && <IconComp size={12} strokeWidth={1.85} />}
                      <span>{act.label}</span>
                    </button>
                  );
                })}
              </div>
            )
          )}
        </>
      )}
    </div>
  );
}
