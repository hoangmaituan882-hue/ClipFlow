// ClipFlow 全站统一 AI 点阵思维组件（ThoughtMatrix）：
// - Act 1（思考中）：Bayer 4×4 有序半色调网点自左向右流淌，右沿亮起 ClipFlow 系统强调色（--cn-accent）写入头
// - Act 1 → 2（凝结）：思考结束瞬间，当前活跃像素点逐列向左滑落并精准归位进圆角胶囊内的山峰轮廓
// - Act 2（收起静息）：胶囊内纯净静态 SVG 山峰指纹，零 rAF（待机 0% CPU）
// - Act 2 → 3（90° 丝带展开）：同一份山峰点阵沿 J 形弧线顺时针剥离旋转 90° 落成左侧竖向时间轨，随即触发自上而下强调色扫描波同步点亮推理步骤
// - Act 3 ↔ 2（逆向折回 & 全程可打断）：悬停任意步骤或波段双向强调色高亮；再次点击平滑斜向折返胶囊槽位

import './thought-matrix.css';

import { ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { prefersReducedMotion } from '@/lib/fluidSpring';

import { Collapsible } from './controls';
import {
  bayer4Threshold,
  buildPairedDots,
  buildThoughtProfile,
  evalLiveBayerField,
  evalRibbonDot,
  evalScanBandIntensity,
  extractReasoningSteps,
  formatThoughtSeconds,
  hashSeed,
  mapStepRanges,
  type PairedMatrixDot,
  type ThoughtStep,
} from './thoughtMatrixModel';

export type { ThoughtStep };

export interface ThoughtMatrixProps {
  /** 是否仍在思考/检索/归纳中 */
  active: boolean;
  /** 模型流式 reasoning 文本（可选，自动拆解成步骤 + 支持查看原文） */
  reasoning?: string | null;
  /** 显式结构化步骤（优先级高于自动拆解，也可与 reasoning 自动合并） */
  steps?: readonly ThoughtStep[];
  /** 思考中底部单行实时状态文案（如「检索今日时间线…」） */
  statusText?: string;
  /** 思考起始时间戳（ms），用于精确计时；未传时在组件内部自动计时 */
  startedAt?: number | null;
  /** 已完成的思考总耗时（ms），用于历史消息静态展示 */
  durationMs?: number | null;
  /** 完成后胶囊自定义前缀动词（默认「已思考」/「Thought for」，如「AI 已归纳」「已检索」） */
  doneVerb?: string;
  /** 思考中自定义前缀动词（默认「思考中」/「Thinking」） */
  liveVerb?: string;
  /** 视觉尺寸：md 用于主对话/AI 助手/问记忆，sm 用于灵动岛/动态卡片 */
  size?: 'sm' | 'md';
  /** 表面配色：auto 跟随系统深浅色，dark 强制适配灵动岛暗色玻璃 */
  surface?: 'auto' | 'dark';
  /** 点阵指纹确定性种子（建议传消息 ID 或段 ID） */
  seed?: string;
}

type MatrixPhase = 'live' | 'crystallizing' | 'collapsed' | 'unfurling' | 'expanded' | 'folding';

interface MatrixPalette {
  accent: string;
  solid: string;
  ghost: string;
}

interface LiveFrameSnapshot {
  cols: number;
  rows: number;
  dotSize: number;
  step: number;
  offsetX: number;
  offsetY: number;
  cssW: number;
  cssH: number;
  elapsedSec: number;
  energy: number;
  seedInt: number;
}

interface CrystallizeParticle {
  sx: number;
  sy: number;
  tx: number;
  ty: number;
  delayFrac: number;
  wasAccent: boolean;
  fadeOut: boolean;
}

interface Point2D {
  x: number;
  y: number;
}

function readPalette(host: HTMLElement | null): MatrixPalette {
  if (!host || typeof window === 'undefined') {
    return {
      accent: '#007aff',
      solid: 'rgba(29, 29, 31, 0.86)',
      ghost: 'rgba(29, 29, 31, 0.065)',
    };
  }
  const cs = window.getComputedStyle(host);
  return {
    accent: cs.getPropertyValue('--tm-accent').trim() || '#007aff',
    solid: cs.getPropertyValue('--tm-dot-solid').trim() || 'rgba(29, 29, 31, 0.86)',
    ghost: cs.getPropertyValue('--tm-dot-ghost').trim() || 'rgba(29, 29, 31, 0.065)',
  };
}

/** 缓存当前主题与系统强调色，避免在 rAF 循环中逐帧调用 getComputedStyle。 */
function useMatrixPaletteRef(
  hostRef: React.RefObject<HTMLDivElement>,
  surface: 'auto' | 'dark',
): React.MutableRefObject<MatrixPalette> {
  const paletteRef = useRef<MatrixPalette>({
    accent: '#007aff',
    solid: 'rgba(29, 29, 31, 0.86)',
    ghost: 'rgba(29, 29, 31, 0.065)',
  });

  useEffect(() => {
    const sync = () => {
      paletteRef.current = readPalette(hostRef.current);
    };
    sync();
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return undefined;
    const mo = new MutationObserver(sync);
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'style', 'class', 'data-accent'],
    });
    return () => mo.disconnect();
  }, [hostRef, surface]);

  return paletteRef;
}

/** 绘制单颗利落的微圆角像素方块（呼应视频的印刷网点/电子墨水颗粒感）。 */
function drawPixelDot(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, radius: number) {
  if (radius <= 0.3) {
    ctx.fillRect(x, y, size, size);
    return;
  }
  ctx.beginPath();
  ctx.roundRect(x, y, size, size, radius);
  ctx.fill();
}

/** 尺寸规范：横向实时矩阵、胶囊山峰与 90° 竖向轨共用一致的微观像素美学。 */
function getMatrixMetrics(size: 'sm' | 'md') {
  if (size === 'sm') {
    return {
      liveRows: 6,
      liveDot: 2.1,
      liveGap: 0.95,
      badgeCols: 16,
      badgeRows: 5,
      badgeDot: 2.0,
      badgeGap: 0.9,
      vDot: 2.1,
      vColGap: 1.05,
      vRowGapMin: 1.15,
      vRowGapMax: 4.0,
      dotRadius: 0.35,
    };
  }
  return {
    liveRows: 7,
    liveDot: 2.5,
    liveGap: 1.1,
    badgeCols: 22,
    badgeRows: 7,
    badgeDot: 2.2,
    badgeGap: 1.0,
    vDot: 2.4,
    vColGap: 1.15,
    vRowGapMin: 1.35,
    vRowGapMax: 4.6,
    dotRadius: 0.42,
  };
}

/** Act 1：Bayer 4×4 有序抖动思考波 + 右沿系统强调色写入头（仅在 live 态运行 rAF）。 */
function LiveDotWaveCanvas({
  hostRef,
  paletteRef,
  size,
  seed,
  energy,
  pulseKey,
  snapshotRef,
}: {
  hostRef: React.RefObject<HTMLDivElement>;
  paletteRef: React.MutableRefObject<MatrixPalette>;
  size: 'sm' | 'md';
  seed: string;
  energy: number;
  pulseKey: string;
  snapshotRef: React.MutableRefObject<LiveFrameSnapshot | null>;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const energyRef = useRef(energy);
  energyRef.current = energy;

  const seedIntRef = useRef(hashSeed(seed));
  seedIntRef.current = hashSeed(seed);

  // 每当阶段文案或推理步数变化时，右侧写入头触发一次轻快脉冲（呼应视频 00:01–00:02 阶段切换）
  const pulseAtRef = useRef<number>(0);
  const lastPulseKeyRef = useRef<string>(pulseKey);
  useEffect(() => {
    if (lastPulseKeyRef.current !== pulseKey) {
      lastPulseKeyRef.current = pulseKey;
      pulseAtRef.current = performance.now();
    }
  }, [pulseKey]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const m = getMatrixMetrics(size);
    const rows = m.liveRows;
    const dotSize = m.liveDot;
    const gap = m.liveGap;
    const step = dotSize + gap;
    const startMs = performance.now();
    const reduced = prefersReducedMotion();

    let rafId = 0;
    let cssW = 240;
    let cssH = rows * step - gap;
    let relOffsetX = 0;
    let relOffsetYBase = 0;

    const syncSize = () => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 10) return;
      cssW = rect.width;
      cssH = rect.height;
      const host = hostRef.current;
      if (host) {
        const hRect = host.getBoundingClientRect();
        relOffsetX = rect.left - hRect.left;
        relOffsetYBase = rect.top - hRect.top;
      } else {
        relOffsetX = 0;
        relOffsetYBase = 0;
      }
      const dpr = Math.min(2.5, window.devicePixelRatio || 1);
      const pw = Math.round(cssW * dpr);
      const ph = Math.round(cssH * dpr);
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    syncSize();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncSize) : null;
    ro?.observe(canvas);
    if (hostRef.current) ro?.observe(hostRef.current);

    const render = (now: number) => {
      const elapsedSec = reduced ? 1.4 : (now - startMs) / 1000;
      const palette = paletteRef.current;
      ctx.clearRect(0, 0, cssW, cssH);

      const cols = Math.max(14, Math.floor((cssW + gap) / step));
      const totalH = rows * step - gap;
      const offsetY = Math.max(0, (cssH - totalH) / 2);
      const seedInt = seedIntRef.current;
      const curEnergy = energyRef.current;

      // 写入头呼吸脉动（阶段切换后 360ms 内右沿轻微收放与星火闪烁）
      const sincePulse = pulseAtRef.current > 0 ? (now - pulseAtRef.current) / 1000 : 99;
      const pulseWave = sincePulse < 0.42 ? Math.sin((sincePulse / 0.42) * Math.PI) : 0;

      // 1. 绘制微弱建筑网格底点，形成精密点阵槽位感
      ctx.fillStyle = palette.ghost;
      ctx.globalAlpha = 1;
      for (let c = 0; c < cols; c += 1) {
        const x = c * step;
        for (let r = 0; r < rows; r += 1) {
          drawPixelDot(ctx, x, offsetY + r * step, dotSize, m.dotRadius);
        }
      }

      // 2. 绘制 Bayer 4×4 有序抖动暗墨云团 + 最右侧强调色写入头
      for (let c = 0; c < cols; c += 1) {
        const x = c * step;
        const isRightEdge = c === cols - 1;
        const isNearEdge = c === cols - 2;

        for (let r = 0; r < rows; r += 1) {
          const y = offsetY + r * step;
          const density = evalLiveBayerField(c, r, cols, rows, elapsedSec, seedInt, curEnergy);
          const threshold = bayer4Threshold(c, r);

          if (isRightEdge) {
            // 右沿强调色写入头：随纵轴波纹轻快跳动，阶段切换瞬间略收放制造活呼吸感
            const edgeSignal = 0.56 + 0.44 * Math.sin(elapsedSec * 9.5 + r * 0.92 + (seedInt % 17));
            const keepEdge = reduced
              ? r > 0 && r < rows - 1
              : edgeSignal > 0.14 + pulseWave * 0.34;
            if (keepEdge) {
              ctx.fillStyle = palette.accent;
              ctx.globalAlpha = reduced ? 0.9 : 0.78 + 0.22 * edgeSignal;
              drawPixelDot(ctx, x, y, dotSize, m.dotRadius);
            }
            continue;
          }

          if (isNearEdge && !reduced && density > threshold * 0.92) {
            // 次右列偶发写入火花：偶有 1–2 颗像素提前染上强调色，过渡更自然
            const spark = Math.sin(elapsedSec * 13.0 + r * 2.1 + c) * 0.5 + 0.5;
            if (spark > 0.72 - pulseWave * 0.28) {
              ctx.fillStyle = palette.accent;
              ctx.globalAlpha = 0.72;
              drawPixelDot(ctx, x, y, dotSize, m.dotRadius);
              continue;
            }
          }

          if (density > threshold) {
            ctx.fillStyle = palette.solid;
            ctx.globalAlpha = 1;
            drawPixelDot(ctx, x, y, dotSize, m.dotRadius);
          }
        }
      }

      ctx.globalAlpha = 1;

      // 记录当前帧参数（复用 ResizeObserver 缓存坐标，rAF 内零同步布局回流），供 active 结束瞬间无缝启动 Act 1 → 2 粒子凝结
      snapshotRef.current = {
        cols,
        rows,
        dotSize,
        step,
        offsetX: relOffsetX,
        offsetY: relOffsetYBase + offsetY,
        cssW,
        cssH,
        elapsedSec,
        energy: curEnergy,
        seedInt,
      };

      if (!reduced) {
        rafId = requestAnimationFrame(render);
      }
    };

    rafId = requestAnimationFrame(render);
    return () => {
      cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [hostRef, paletteRef, size, snapshotRef]);

  return <canvas ref={canvasRef} className="cn-tm__canvas" aria-hidden="true" />;
}

/** Act 2：凝结后的静息态「山峰点阵指纹」静态 SVG（纯静谧墨色，零 rAF，0% CPU）。 */
function CrystallizedMountainBadge({
  profile,
  rows,
  size,
  hidden,
  svgRef,
}: {
  profile: readonly number[];
  rows: number;
  size: 'sm' | 'md';
  hidden: boolean;
  svgRef: React.RefObject<SVGSVGElement>;
}) {
  const m = getMatrixMetrics(size);
  const dot = m.badgeDot;
  const step = dot + m.badgeGap;
  const w = profile.length * step - m.badgeGap;
  const h = rows * step - m.badgeGap;

  return (
    <svg
      ref={svgRef}
      width={w}
      height={h}
      viewBox={`0 0 ${w} ${h}`}
      className="cn-tm__badge-svg"
      style={hidden ? { visibility: 'hidden' } : undefined}
      aria-hidden="true"
    >
      {profile.map((colH, c) =>
        Array.from({ length: colH }, (_, k) => {
          const r = rows - 1 - k;
          return (
            <rect
              key={`${c}-${r}`}
              x={c * step}
              y={r * step}
              width={dot}
              height={dot}
              rx={m.dotRadius}
              className="cn-tm__badge-dot"
            />
          );
        }),
      )}
    </svg>
  );
}

/** Act 3：90° 顺时针展开后的左对齐竖向点阵时间轨（与山峰同一份 profile，支持双向悬停高亮）。 */
function VerticalDotTrack({
  profile,
  maxCols,
  slices,
  hoveredStep,
  onHoverStep,
  size,
  rowStep,
  hidden,
  svgRef,
}: {
  profile: readonly number[];
  maxCols: number;
  slices: readonly { stepIndex: number; startRow: number; endRow: number }[];
  hoveredStep: number | null;
  onHoverStep: (idx: number | null) => void;
  size: 'sm' | 'md';
  rowStep: number;
  hidden: boolean;
  svgRef: React.RefObject<SVGSVGElement>;
}) {
  const m = getMatrixMetrics(size);
  const dot = m.vDot;
  const colStep = dot + m.vColGap;
  const w = maxCols * colStep - m.vColGap;
  const h = Math.max(dot, (profile.length - 1) * rowStep + dot);

  const ownerOfRow = (r: number): number => {
    for (const s of slices) {
      if (r >= s.startRow && r < s.endRow) return s.stepIndex;
    }
    return slices.length > 0 ? slices[slices.length - 1]!.stepIndex : 0;
  };

  return (
    <div className="cn-tm__vtrack" onMouseLeave={() => onHoverStep(null)}>
      <svg
        ref={svgRef}
        width={w}
        height={h}
        viewBox={`0 0 ${w} ${h}`}
        className="cn-tm__vsvg"
        style={hidden ? { visibility: 'hidden' } : undefined}
        aria-hidden="true"
      >
        {profile.map((rowW, r) => {
          const owner = ownerOfRow(r);
          const isLit = hoveredStep === owner;
          const isDim = hoveredStep !== null && !isLit;
          return (
            <g key={r} onMouseEnter={() => onHoverStep(owner)} style={{ cursor: 'pointer' }}>
              <rect x={0} y={Math.max(0, r * rowStep - 1)} width={w + 4} height={rowStep + 1} fill="transparent" />
              {Array.from({ length: rowW }, (_, level) => (
                <rect
                  key={level}
                  x={level * colStep}
                  y={r * rowStep}
                  width={dot}
                  height={dot}
                  rx={m.dotRadius}
                  className={`cn-tm__vdot${isLit ? ' is-lit' : isDim ? ' is-dim' : ''}`}
                />
              ))}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** 根据快照构造 Act 1 → Act 2 粒子凝结轨迹（按横坐标排序配对，自然形成视频 00:03 的斜向聚拢流）。 */
function buildCrystallizeParticles(
  snap: LiveFrameSnapshot,
  profile: readonly number[],
  badgeOriginX: number,
  badgeOriginY: number,
  size: 'sm' | 'md',
): CrystallizeParticle[] {
  const m = getMatrixMetrics(size);
  const badgeStep = m.badgeDot + m.badgeGap;

  const targets: { x: number; y: number }[] = [];
  for (let c = 0; c < profile.length; c += 1) {
    const h = Math.max(1, profile[c]!);
    for (let k = 0; k < h; k += 1) {
      targets.push({
        x: badgeOriginX + c * badgeStep,
        y: badgeOriginY + (m.badgeRows - 1 - k) * badgeStep,
      });
    }
  }

  const sources: { x: number; y: number; wasAccent: boolean }[] = [];
  for (let c = 0; c < snap.cols; c += 1) {
    const x = snap.offsetX + c * snap.step;
    const isRight = c === snap.cols - 1;
    for (let r = 0; r < snap.rows; r += 1) {
      const y = snap.offsetY + r * snap.step;
      if (isRight) {
        sources.push({ x, y, wasAccent: true });
        continue;
      }
      const d = evalLiveBayerField(c, r, snap.cols, snap.rows, snap.elapsedSec, snap.seedInt, snap.energy);
      if (d > bayer4Threshold(c, r)) {
        sources.push({ x, y, wasAccent: false });
      }
    }
  }

  // 若快照采样点少于目标点数（极窄容器），补足源点保证山峰完整落地
  if (sources.length < targets.length) {
    const baseLen = Math.max(1, sources.length);
    for (let i = sources.length; i < targets.length; i += 1) {
      const fallback = sources[i % baseLen] ?? {
        x: snap.offsetX + (i / targets.length) * snap.cssW,
        y: snap.offsetY + (i % snap.rows) * snap.step,
        wasAccent: false,
      };
      sources.push({ ...fallback });
    }
  }

  // 均按从左到右、从下到上排序，避免粒子交叉打结，呈现清爽的扫入落位
  sources.sort((a, b) => a.x - b.x || b.y - a.y);
  targets.sort((a, b) => a.x - b.x || b.y - a.y);

  const liveSpanW = Math.max(40, snap.cssW);
  const particles: CrystallizeParticle[] = [];

  // 先配对飞向目标山峰的点（均匀跨越整个实时条宽度抽样）
  const usedIdx = new Set<number>();
  for (let i = 0; i < targets.length; i += 1) {
    const sIdx = Math.min(sources.length - 1, Math.floor((i / targets.length) * sources.length));
    usedIdx.add(sIdx);
    const src = sources[sIdx]!;
    const dst = targets[i]!;
    const normX = Math.max(0, Math.min(1, (src.x - snap.offsetX) / liveSpanW));
    particles.push({
      sx: src.x,
      sy: src.y,
      tx: dst.x,
      ty: dst.y,
      delayFrac: normX * 0.28,
      wasAccent: src.wasAccent,
      fadeOut: false,
    });
  }

  // 适量保留余下右侧尾流散点（最多 48 颗），向左滑移同时渐隐，再现视频 00:03 右侧飘散收尾
  const maxExtras = 48;
  const remaining = sources.length - usedIdx.size;
  const stride = Math.max(1, Math.ceil(remaining / maxExtras));
  let extraCount = 0;
  for (let i = 0; i < sources.length && extraCount < maxExtras; i += stride) {
    if (usedIdx.has(i)) continue;
    const src = sources[i]!;
    const dst = targets[Math.min(targets.length - 1, Math.floor((i / sources.length) * targets.length))]!;
    const normX = Math.max(0, Math.min(1, (src.x - snap.offsetX) / liveSpanW));
    particles.push({
      sx: src.x,
      sy: src.y,
      tx: dst.x + 10 + (i % 5) * 3,
      ty: dst.y,
      delayFrac: normX * 0.24,
      wasAccent: src.wasAccent,
      fadeOut: true,
    });
    extraCount += 1;
  }

  return particles;
}

export function ThoughtMatrix({
  active,
  reasoning,
  steps: explicitSteps,
  statusText,
  startedAt,
  durationMs,
  doneVerb,
  liveVerb,
  size = 'md',
  surface = 'auto',
  seed = 'tm',
}: ThoughtMatrixProps) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');

  const hostRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const badgeSvgRef = useRef<SVGSVGElement | null>(null);
  const vsvgRef = useRef<SVGSVGElement | null>(null);
  const stepsListRef = useRef<HTMLDivElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const paletteRef = useMatrixPaletteRef(hostRef, surface);
  const liveSnapshotRef = useRef<LiveFrameSnapshot | null>(null);
  const badgeAnchorRef = useRef<Point2D | null>(null);
  const trackAnchorRef = useRef<Point2D | null>(null);
  const midFlightPosRef = useRef<Point2D[] | null>(null);
  const prevActiveRef = useRef<boolean>(active);

  const autoStartRef = useRef<number>(startedAt ?? Date.now());
  const [elapsedMs, setElapsedMs] = useState<number>(() =>
    durationMs !== null && durationMs !== undefined
      ? durationMs
      : startedAt
        ? Math.max(0, Date.now() - startedAt)
        : 0,
  );
  const [phase, setPhase] = useState<MatrixPhase>(() => (active ? 'live' : 'collapsed'));
  const [rawOpen, setRawOpen] = useState(false);
  const [hoveredStep, setHoveredStep] = useState<number | null>(null);
  const [measuredStepsH, setMeasuredStepsH] = useState<number>(0);

  const m = getMatrixMetrics(size);

  // 同步外部传入的起始时间或最终完成耗时
  useEffect(() => {
    if (active) {
      const origin = startedAt ?? autoStartRef.current;
      autoStartRef.current = origin;
      setElapsedMs(Math.max(0, Date.now() - origin));
      const timer = window.setInterval(() => {
        if (document.hidden) return;
        setElapsedMs(Math.max(0, Date.now() - origin));
      }, 250);
      return () => window.clearInterval(timer);
    }
    if (durationMs !== null && durationMs !== undefined) {
      setElapsedMs(Math.max(0, durationMs));
    } else if (startedAt) {
      setElapsedMs(Math.max(1000, Date.now() - startedAt));
    }
    return undefined;
  }, [active, startedAt, durationMs]);

  // 监听 active 切换：由 true → false 时无缝触发 Act 1 → 2 粒子凝结；若历史消息初始即 false 则直接静息
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = active;
    if (active) {
      midFlightPosRef.current = null;
      setHoveredStep(null);
      setRawOpen(false);
      setPhase('live');
      return;
    }
    if (wasActive && !active) {
      if (!prefersReducedMotion() && liveSnapshotRef.current) {
        setPhase('crystallizing');
      } else {
        setPhase('collapsed');
      }
    }
  }, [active]);

  // 合并显式步骤与 reasoning 自动拆解步骤
  const resolvedSteps = useMemo<ThoughtStep[]>(() => {
    const parsed = extractReasoningSteps(reasoning, isZh);
    if (explicitSteps && explicitSteps.length > 0) {
      return [...explicitSteps, ...parsed].slice(0, 6);
    }
    return parsed;
  }, [explicitSteps, reasoning, isZh]);

  const hasExpandableTrace = resolvedSteps.length > 0 || Boolean(reasoning?.trim());

  // 同一份 profile 同时用于横向山峰与 90° 左对齐竖向轨（每颗点 1:1 物理连续）
  const profile = useMemo(
    () => buildThoughtProfile(resolvedSteps, m.badgeCols, m.badgeRows, seed),
    [resolvedSteps, m.badgeCols, m.badgeRows, seed],
  );
  const vSlices = useMemo(() => mapStepRanges(resolvedSteps, profile.length), [resolvedSteps, profile.length]);

  // 测量展开态步骤区真实高度，让竖向点阵轨顶部齐平第 1 步标题、底部齐平末步简述
  const isTraceOpen = phase === 'unfurling' || phase === 'expanded';
  useLayoutEffect(() => {
    const el = stepsListRef.current;
    if (!el || resolvedSteps.length === 0) return;
    const measure = () => {
      const h = el.scrollHeight;
      if (h > 16) setMeasuredStepsH(h);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [resolvedSteps, isTraceOpen, size]);

  const vRowStep = useMemo(() => {
    const fallbackH = Math.max(size === 'sm' ? 66 : 92, resolvedSteps.length * (size === 'sm' ? 32 : 42));
    const targetH = measuredStepsH > 20 ? measuredStepsH - 4 : fallbackH;
    const ideal = (targetH - m.vDot) / Math.max(1, profile.length - 1);
    return Math.max(m.vDot + m.vRowGapMin, Math.min(m.vDot + m.vRowGapMax, ideal));
  }, [measuredStepsH, resolvedSteps.length, profile.length, m.vDot, m.vRowGapMin, m.vRowGapMax, size]);

  // 点击胶囊：展开 ↔ 收起（全程可打断，若在飞行途中点击直接从当前像素位置丝滑折返）
  const handleToggle = useCallback(() => {
    if (!hasExpandableTrace) return;
    const reduced = prefersReducedMotion();

    if (phase === 'collapsed' || phase === 'crystallizing') {
      if (badgeSvgRef.current && hostRef.current) {
        const hRect = hostRef.current.getBoundingClientRect();
        const bRect = badgeSvgRef.current.getBoundingClientRect();
        if (bRect.width > 4) {
          badgeAnchorRef.current = { x: bRect.left - hRect.left, y: bRect.top - hRect.top };
        }
      }
      midFlightPosRef.current = null;
      setPhase(reduced ? 'expanded' : 'unfurling');
      return;
    }

    if (phase === 'expanded') {
      if (vsvgRef.current && hostRef.current) {
        const hRect = hostRef.current.getBoundingClientRect();
        const vRect = vsvgRef.current.getBoundingClientRect();
        if (vRect.height > 8) {
          trackAnchorRef.current = { x: vRect.left - hRect.left, y: vRect.top - hRect.top };
        }
      }
      setHoveredStep(null);
      setRawOpen(false);
      midFlightPosRef.current = null;
      setPhase(reduced ? 'collapsed' : 'folding');
      return;
    }

    if (phase === 'unfurling') {
      setHoveredStep(null);
      setRawOpen(false);
      setPhase(reduced ? 'collapsed' : 'folding');
      return;
    }

    if (phase === 'folding') {
      setPhase(reduced ? 'expanded' : 'unfurling');
    }
  }, [hasExpandableTrace, phase]);

  // ── 统一过渡画布引擎：驱动 Act 1→2 凝结、Act 2→3 90° 丝带展开+扫描波、Act 3→2 逆向折回 ──
  const isMorphing = phase === 'crystallizing' || phase === 'unfurling' || phase === 'folding';

  useEffect(() => {
    if (!isMorphing) return undefined;
    const canvas = overlayCanvasRef.current;
    const host = hostRef.current;
    if (!canvas || !host) {
      setPhase(phase === 'unfurling' ? 'expanded' : 'collapsed');
      return undefined;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      setPhase(phase === 'unfurling' ? 'expanded' : 'collapsed');
      return undefined;
    }

    const dpr = Math.min(2.5, window.devicePixelRatio || 1);
    const pillRect = pillRef.current?.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    const badgeStep = m.badgeDot + m.badgeGap;
    const badgeW = profile.length * badgeStep - m.badgeGap;
    const badgeH = m.badgeRows * badgeStep - m.badgeGap;

    // 锚定胶囊内横向山峰的精确坐标
    const pillH = pillRect?.height ?? (size === 'sm' ? 28 : 35);
    let badgeOriginX = badgeAnchorRef.current?.x ?? (size === 'sm' ? 9 : 11);
    let badgeOriginY = badgeAnchorRef.current?.y ?? (pillH - badgeH) / 2;
    if (badgeSvgRef.current) {
      const bRect = badgeSvgRef.current.getBoundingClientRect();
      if (bRect.width > badgeW * 0.7) {
        badgeOriginX = bRect.left - hostRect.left;
        badgeOriginY = bRect.top - hostRect.top;
        badgeAnchorRef.current = { x: badgeOriginX, y: badgeOriginY };
      }
    }

    // 锚定 90° 竖向点阵轨的精确目标坐标（与 .cn-tm__trace padding-top + .cn-tm__vtrack padding-top 像素齐平）
    const tracePadTop = size === 'sm' ? 9 : 12;
    const vtrackPadTop = 2;
    const trackOriginX = phase === 'folding' && trackAnchorRef.current ? trackAnchorRef.current.x : 2;
    const trackOriginY =
      phase === 'folding' && trackAnchorRef.current
        ? trackAnchorRef.current.y
        : pillH + tracePadTop + vtrackPadTop;
    const trackColStep = m.vDot + m.vColGap;
    const trackH = (profile.length - 1) * vRowStep + m.vDot;

    // 计算覆盖层画布逻辑尺寸（允许向右舒展 J 弧而不被裁切）
    const snap = liveSnapshotRef.current;
    const canvasW = Math.max(
      hostRect.width,
      snap ? snap.offsetX + snap.cssW + 12 : 0,
      badgeOriginX + badgeW + 96,
    );
    const canvasH = Math.max(
      pillH + 12,
      phase === 'crystallizing' ? pillH + 28 : trackOriginY + trackH + 16,
    );

    canvas.style.width = `${canvasW}px`;
    canvas.style.height = `${canvasH}px`;
    canvas.width = Math.round(canvasW * dpr);
    canvas.height = Math.round(canvasH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let rafId = 0;
    const startMs = performance.now();

    // ── 分支 A：Act 1 → Act 2 粒子凝结（470ms） ──
    if (phase === 'crystallizing') {
      if (!snap) {
        setPhase('collapsed');
        return undefined;
      }
      const particles = buildCrystallizeParticles(snap, profile, badgeOriginX, badgeOriginY, size);
      const totalDur = 470;

      const tickCrystallize = (now: number) => {
        const elapsed = now - startMs;
        const tGlobal = Math.min(1, elapsed / totalDur);
        const palette = paletteRef.current;
        ctx.clearRect(0, 0, canvasW, canvasH);

        for (let i = 0; i < particles.length; i += 1) {
          const p = particles[i]!;
          const local = Math.max(0, Math.min(1, (tGlobal - p.delayFrac) / (1 - p.delayFrac)));
          const inv = 1 - local;
          const ease = 1 - inv * inv * inv * inv; // quart out：前段果断收拢、末端细腻落位
          const x = p.sx + (p.tx - p.sx) * ease;
          const y = p.sy + (p.ty - p.sy) * ease;
          const dotSz = snap.dotSize + (m.badgeDot - snap.dotSize) * ease;

          const baseAlpha = p.fadeOut ? Math.max(0, 1 - local * 1.35) : 1;
          if (baseAlpha <= 0.02) continue;

          ctx.fillStyle = palette.solid;
          ctx.globalAlpha = baseAlpha;
          drawPixelDot(ctx, x, y, dotSz, m.dotRadius);

          // 原右侧强调色写入头在前 180ms 柔和褪回静谧墨色
          if (p.wasAccent && tGlobal < 0.42) {
            const accentAlpha = baseAlpha * (1 - tGlobal / 0.42);
            if (accentAlpha > 0.02) {
              ctx.fillStyle = palette.accent;
              ctx.globalAlpha = accentAlpha;
              drawPixelDot(ctx, x, y, dotSz, m.dotRadius);
            }
          }
        }

        ctx.globalAlpha = 1;
        if (tGlobal < 1) {
          rafId = requestAnimationFrame(tickCrystallize);
        } else {
          liveSnapshotRef.current = null;
          setPhase('collapsed');
        }
      };

      rafId = requestAnimationFrame(tickCrystallize);
      return () => cancelAnimationFrame(rafId);
    }

    // ── 分支 B：Act 2 ↔ Act 3 90° 丝带展开（含自上而下扫描波）或逆向折回 ──
    const pairedDots: PairedMatrixDot[] = buildPairedDots({
      profile,
      badgeOriginX,
      badgeOriginY,
      badgeStep,
      badgeRows: m.badgeRows,
      trackOriginX,
      trackOriginY,
      trackColStep,
      trackRowStep: vRowStep,
    });

    // 若从飞行途中被打断，改用中断瞬间的实时位置作为起点，实现真正的 0 跳变可打断动画
    const interruptStarts =
      midFlightPosRef.current && midFlightPosRef.current.length === pairedDots.length
        ? midFlightPosRef.current
        : null;
    const isUnfurl = phase === 'unfurling';
    const arcDur = isUnfurl ? 360 : 300;
    const scanStart = 290;
    const scanDur = 350;
    const totalDur = isUnfurl ? scanStart + scanDur : arcDur;
    const livePositions: Point2D[] = new Array(pairedDots.length);

    const tickRibbon = (now: number) => {
      const elapsed = now - startMs;
      const arcProgress = Math.min(1, elapsed / arcDur);
      const scanProgress = isUnfurl ? Math.max(0, Math.min(1, (elapsed - scanStart) / scanDur)) : 0;
      const palette = paletteRef.current;

      ctx.clearRect(0, 0, canvasW, canvasH);

      for (let i = 0; i < pairedDots.length; i += 1) {
        const dot = pairedDots[i]!;
        let pos: Point2D;

        if (interruptStarts) {
          const from = interruptStarts[i]!;
          const toX = isUnfurl ? dot.vX : dot.hX;
          const toY = isUnfurl ? dot.vY : dot.hY;
          const inv = 1 - arcProgress;
          const ease = 1 - inv * inv * inv;
          pos = {
            x: from.x + (toX - from.x) * ease,
            y: from.y + (toY - from.y) * ease,
          };
        } else {
          pos = evalRibbonDot(dot, profile.length, arcProgress, isUnfurl ? 'unfurl' : 'fold');
        }

        livePositions[i] = pos;
        const dotSz = isUnfurl
          ? m.badgeDot + (m.vDot - m.badgeDot) * arcProgress
          : m.vDot + (m.badgeDot - m.vDot) * arcProgress;

        // 1. 基底静谧墨点
        ctx.fillStyle = palette.solid;
        ctx.globalAlpha = 1;
        drawPixelDot(ctx, pos.x, pos.y, dotSz, m.dotRadius);

        // 2. 展开落地时：自上而下强调色扫描波（视频 00:05–00:06）
        if (isUnfurl && scanProgress > 0 && scanProgress < 1) {
          const scanMix = evalScanBandIntensity(dot.col, profile.length, scanProgress);
          if (scanMix > 0.03) {
            ctx.fillStyle = palette.accent;
            ctx.globalAlpha = scanMix;
            drawPixelDot(ctx, pos.x, pos.y, dotSz, m.dotRadius);
          }
        }
      }

      ctx.globalAlpha = 1;
      midFlightPosRef.current = livePositions;

      if (elapsed < totalDur) {
        rafId = requestAnimationFrame(tickRibbon);
      } else {
        midFlightPosRef.current = null;
        setPhase(isUnfurl ? 'expanded' : 'collapsed');
      }
    };

    rafId = requestAnimationFrame(tickRibbon);
    return () => cancelAnimationFrame(rafId);
  }, [isMorphing, phase, profile, vRowStep, size, m.badgeDot, m.badgeGap, m.badgeRows, m.vDot, m.vColGap, m.dotRadius, paletteRef]);

  // 实时底部状态：优先调用方传入，其次实时提取 reasoning 最新一步标题
  const liveStatus = useMemo(() => {
    if (statusText?.trim()) return statusText.trim();
    if (resolvedSteps.length > 0) {
      const latest = resolvedSteps[resolvedSteps.length - 1]!;
      return `${latest.title}…`;
    }
    return isZh ? '正在分析与整理思路…' : 'Analyzing and reasoning…';
  }, [statusText, resolvedSteps, isZh]);

  const energy = (reasoning?.length ?? 0) + (explicitSteps?.length ?? 0) * 60;
  const showSeconds = elapsedMs >= 500 || active;
  const secStr = formatThoughtSeconds(Math.max(active ? 0 : 1000, elapsedMs));

  const liveLabel = liveVerb
    ? `${liveVerb} ${secStr}`
    : isZh
      ? `思考中 ${secStr}`
      : `Thinking ${secStr}`;

  const doneLabel = doneVerb
    ? showSeconds
      ? `${doneVerb} · ${secStr}`
      : doneVerb
    : showSeconds
      ? isZh
        ? `已思考 ${secStr}`
        : `Thought for ${secStr}`
      : isZh
        ? '思考过程'
        : 'Thought';

  // 展开时每个步骤的入场延迟与强调色扫描波严格对齐
  const stepRevealDelayMs = (idx: number): number => {
    const slice = vSlices[idx];
    if (!slice || profile.length <= 0) return 260 + idx * 45;
    const norm = slice.startRow / profile.length;
    return Math.round(255 + norm * 250);
  };

  return (
    <div
      ref={hostRef}
      className={`cn-tm cn-tm--${size}`}
      data-surface={surface}
      data-phase={phase}
      data-active={active ? 'true' : 'false'}
    >
      {phase === 'live' ? (
        <div className="cn-tm__live" role="status" aria-live="polite">
          <div className="cn-tm__live-row">
            <div className="cn-tm__canvas-wrap">
              <LiveDotWaveCanvas
                hostRef={hostRef}
                paletteRef={paletteRef}
                size={size}
                seed={seed}
                energy={energy}
                pulseKey={liveStatus}
                snapshotRef={liveSnapshotRef}
              />
            </div>
            <span className="cn-tm__timer cn-numeric">{liveLabel}</span>
          </div>
          {liveStatus && (
            <div key={liveStatus} className="cn-tm__status">
              {liveStatus}
            </div>
          )}
        </div>
      ) : (
        <>
          <button
            ref={pillRef}
            type="button"
            className={`cn-tm__pill${isTraceOpen ? ' is-open' : ''}${phase === 'crystallizing' ? ' is-crystallizing' : ''}`}
            disabled={!hasExpandableTrace}
            aria-expanded={hasExpandableTrace ? isTraceOpen : undefined}
            onClick={handleToggle}
          >
            <span className="cn-tm__badge-wrap" aria-hidden="true">
              <CrystallizedMountainBadge
                profile={profile}
                rows={m.badgeRows}
                size={size}
                hidden={isMorphing}
                svgRef={badgeSvgRef}
              />
            </span>
            <span className="cn-tm__pill-label cn-numeric">{doneLabel}</span>
            {hasExpandableTrace && <ChevronRight size={size === 'sm' ? 12 : 13} className="cn-tm__chev" />}
          </button>

          {hasExpandableTrace && (
            <Collapsible open={isTraceOpen} className="cn-tm__collapse">
              <div className={`cn-tm__trace${phase === 'folding' ? ' is-folding' : ''}`}>
                {resolvedSteps.length > 0 && (
                  <div className="cn-tm__trace-main">
                    <VerticalDotTrack
                      profile={profile}
                      maxCols={m.badgeRows}
                      slices={vSlices}
                      hoveredStep={hoveredStep}
                      onHoverStep={setHoveredStep}
                      size={size}
                      rowStep={vRowStep}
                      hidden={isMorphing}
                      svgRef={vsvgRef}
                    />
                    <div
                      ref={stepsListRef}
                      className="cn-tm__steps"
                      onMouseLeave={() => setHoveredStep(null)}
                    >
                      {resolvedSteps.map((st, idx) => (
                        <div
                          key={st.id}
                          className={`cn-tm__step${hoveredStep === idx ? ' is-lit' : ''}${phase === 'unfurling' ? ' is-revealing' : ''}`}
                          style={
                            phase === 'unfurling'
                              ? ({ '--tm-step-delay': `${stepRevealDelayMs(idx)}ms` } as React.CSSProperties)
                              : undefined
                          }
                          onMouseEnter={() => setHoveredStep(idx)}
                        >
                          <span className="cn-tm__step-title">{st.title}</span>
                          {st.detail && <span className="cn-tm__step-detail">{st.detail}</span>}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {reasoning?.trim() && (
                  <div className="cn-tm__raw-wrap">
                    <button
                      type="button"
                      className="cn-tm__raw-toggle"
                      onClick={() => setRawOpen((v) => !v)}
                    >
                      {rawOpen
                        ? isZh
                          ? '收起完整原文'
                          : 'Hide raw reasoning'
                        : isZh
                          ? '查看完整思考原文'
                          : 'View raw reasoning'}
                    </button>
                    <Collapsible open={rawOpen}>
                      <div className="cn-tm__raw-body">{reasoning.trim()}</div>
                    </Collapsible>
                  </div>
                )}
              </div>
            </Collapsible>
          )}
        </>
      )}

      {isMorphing && (
        <canvas ref={overlayCanvasRef} className="cn-tm__morph-overlay" aria-hidden="true" />
      )}
    </div>
  );
}
