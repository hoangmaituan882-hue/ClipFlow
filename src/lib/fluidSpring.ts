// Apple Fluid Interfaces 公共物理弹簧引擎（零外部依赖，从 yabbistir 提升为全站复用）：
// - Spring1D：对齐 WWDC23 `Spring(response:dampingFraction:)` 阻尼弹簧求解器，中途 retarget 严格保持当前位置与速度向量
// - useSpring1D / useSpring2D：基于 rAF 直接驱动 DOM 样式（零每帧 React 重渲染，60–240Hz 丝滑）
// - useFluidPresence：基于状态的可打断进退场（退场中途再次触发立即原位反向弹回，绝不重置跳帧）
// - 遵循 Reduced Motion 双轨守护（@media prefers-reduced-motion + [data-reduced-motion='true']）

import { useEffect, useLayoutEffect, useRef, useState } from 'react';

export interface SpringConfig {
  /** 弹簧自然周期（秒），越小越干脆，Apple UI 常用 0.20–0.32 */
  response: number;
  /** 阻尼比：1.0 临界阻尼（无回弹），0.85–0.92 轻微柔顺收敛，0.70 弹性明显 */
  dampingFraction: number;
  /** 位置收敛阈值（px） */
  precision?: number;
  /** 速度收敛阈值（px/s） */
  velocityPrecision?: number;
}

export const FLUID_SPRING_SNAPPY: SpringConfig = {
  response: 0.22,
  dampingFraction: 0.9,
  precision: 0.25,
  velocityPrecision: 1.5,
};

export const FLUID_SPRING_PILL: SpringConfig = {
  response: 0.24,
  dampingFraction: 0.88,
  precision: 0.25,
  velocityPrecision: 1.5,
};

export const FLUID_SPRING_CARD: SpringConfig = {
  response: 0.27,
  dampingFraction: 0.9,
  precision: 0.3,
  velocityPrecision: 2,
};

/** 1D 阻尼弹簧求解器：支持任意时刻无损重定目标（Retargeting）与速度保持（Velocity Preservation） */
export class Spring1D {
  value: number;
  velocity = 0;
  target: number;

  constructor(initial: number) {
    this.value = initial;
    this.target = initial;
  }

  /** 瞬移到目标值并清零速度（用于首次挂载或关闭动画 / prefers-reduced-motion） */
  snap(v: number): void {
    this.value = v;
    this.target = v;
    this.velocity = 0;
  }

  /** 中途修改目标：保留当前位置与速度向量，自然拐向新目标 */
  setTarget(next: number): void {
    this.target = next;
  }

  /** 推进物理状态 `dt` 秒，返回是否仍在运动中 */
  step(dt: number, cfg: SpringConfig): boolean {
    const response = Math.max(0.04, cfg.response);
    const omega = (2 * Math.PI) / response;
    const stiffness = omega * omega;
    const damping = 2 * Math.max(0.1, cfg.dampingFraction) * omega;
    const posEps = cfg.precision ?? 0.25;
    const velEps = cfg.velocityPrecision ?? 1.5;

    // 限制单帧最大步长并用 240Hz 子步长积分，保证高刷/卡帧均绝对稳定不发散
    const clampedDt = Math.min(Math.max(dt, 0), 0.05);
    const maxSub = 1 / 240;
    let rem = clampedDt;
    while (rem > 1e-6) {
      const h = Math.min(rem, maxSub);
      const disp = this.value - this.target;
      const accel = -stiffness * disp - damping * this.velocity;
      this.velocity += accel * h;
      this.value += this.velocity * h;
      rem -= h;
    }

    if (Math.abs(this.value - this.target) <= posEps && Math.abs(this.velocity) <= velEps) {
      this.value = this.target;
      this.velocity = 0;
      return false;
    }
    return true;
  }
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined') return false;
  if (document.documentElement.dataset.reducedMotion === 'true') return true;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * 1D 弹簧动画钩子：通过 `onFrame(value)` 直接写 DOM，避免 React 每帧 re-render。
 * `target === null` 时挂起并重置首帧标记；重新出现时首帧直接对齐无跳动，后续变更全部带速度保持丝滑过渡。
 */
export function useSpring1D(
  target: number | null,
  config: SpringConfig,
  animate: boolean,
  onFrame: (value: number) => void,
): void {
  const springRef = useRef<Spring1D | null>(null);
  const rafRef = useRef(0);
  const lastTsRef = useRef(0);
  const onFrameRef = useRef(onFrame);
  onFrameRef.current = onFrame;
  const cfgRef = useRef(config);
  cfgRef.current = config;

  useLayoutEffect(() => {
    if (target === null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      springRef.current = null;
      return;
    }

    const shouldAnimate = animate && !prefersReducedMotion();
    if (!springRef.current || !shouldAnimate) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      springRef.current = new Spring1D(target);
      onFrameRef.current(target);
      return;
    }

    const sp = springRef.current;
    sp.setTarget(target);
    if (rafRef.current !== 0) return;

    lastTsRef.current = performance.now();
    const tick = (now: number) => {
      const dt = (now - lastTsRef.current) / 1000;
      lastTsRef.current = now;
      const active = sp.step(dt, cfgRef.current);
      onFrameRef.current(sp.value);
      if (active) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        rafRef.current = 0;
      }
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [target, animate]);

  useEffect(() => {
    return () => {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    };
  }, []);
}

/**
 * 2D 弹簧动画钩子（例如胶囊的 `left + width`、预览卡片的 `top + height`）：
 * 同步驱动双轴弹簧并在中途变更目标时严格保持各自的速度向量。
 */
export function useSpring2D(
  target: { a: number; b: number } | null,
  config: SpringConfig,
  animate: boolean,
  onFrame: (a: number, b: number) => void,
): void {
  const aRef = useRef<Spring1D | null>(null);
  const bRef = useRef<Spring1D | null>(null);
  const rafRef = useRef(0);
  const lastTsRef = useRef(0);
  const onFrameRef = useRef(onFrame);
  onFrameRef.current = onFrame;
  const cfgRef = useRef(config);
  cfgRef.current = config;

  const ta = target?.a ?? null;
  const tb = target?.b ?? null;

  useLayoutEffect(() => {
    if (ta === null || tb === null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      aRef.current = null;
      bRef.current = null;
      return;
    }

    const shouldAnimate = animate && !prefersReducedMotion();
    if (!aRef.current || !bRef.current || !shouldAnimate) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      aRef.current = new Spring1D(ta);
      bRef.current = new Spring1D(tb);
      onFrameRef.current(ta, tb);
      return;
    }

    const sa = aRef.current;
    const sb = bRef.current;
    sa.setTarget(ta);
    sb.setTarget(tb);
    if (rafRef.current !== 0) return;

    lastTsRef.current = performance.now();
    const tick = (now: number) => {
      const dt = (now - lastTsRef.current) / 1000;
      lastTsRef.current = now;
      const aliveA = sa.step(dt, cfgRef.current);
      const aliveB = sb.step(dt, cfgRef.current);
      onFrameRef.current(sa.value, sb.value);
      if (aliveA || aliveB) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        rafRef.current = 0;
      }
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [ta, tb, animate]);

  useEffect(() => {
    return () => {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    };
  }, []);
}

export type FluidPresenceState = 'entering' | 'open' | 'closing';

/**
 * Apple 式可打断浮层生命周期：
 * - 状态切换由 CSS `transition` 驱动而非一次性 `@keyframes`
 * - 退场途中（`closing`）若再次打开，直接取消卸载定时器并原地反向平滑回到 `open`，绝不闪烁重播
 */
export function useFluidPresence(
  open: boolean,
  closeMs = 155,
  reduced = false,
): { mounted: boolean; state: FluidPresenceState } {
  const [mounted, setMounted] = useState(open);
  const [state, setState] = useState<FluidPresenceState>(open ? 'open' : 'closing');
  const closeTimerRef = useRef<number | undefined>(undefined);
  const raf1Ref = useRef(0);
  const raf2Ref = useRef(0);

  useEffect(() => {
    window.clearTimeout(closeTimerRef.current);
    cancelAnimationFrame(raf1Ref.current);
    cancelAnimationFrame(raf2Ref.current);

    if (open) {
      if (reduced || prefersReducedMotion()) {
        setMounted(true);
        setState('open');
        return;
      }
      if (mounted) {
        raf1Ref.current = requestAnimationFrame(() => setState('open'));
      } else {
        setMounted(true);
        setState('entering');
        raf1Ref.current = requestAnimationFrame(() => {
          raf2Ref.current = requestAnimationFrame(() => setState('open'));
        });
      }
      return;
    }

    if (!mounted) return;
    if (reduced || prefersReducedMotion()) {
      setState('closing');
      setMounted(false);
      return;
    }
    setState('closing');
    closeTimerRef.current = window.setTimeout(() => {
      setMounted(false);
    }, closeMs);
  }, [open, mounted, closeMs, reduced]);

  useEffect(() => {
    return () => {
      window.clearTimeout(closeTimerRef.current);
      cancelAnimationFrame(raf1Ref.current);
      cancelAnimationFrame(raf2Ref.current);
    };
  }, []);

  return { mounted, state };
}
