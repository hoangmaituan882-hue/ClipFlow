// 产品级入场动效引擎：弹簧 linear() 采样器、贝塞尔过冲求解器、CSS 令牌实时同步、
// WAAPI 叠加动效（composite: 'add'）、FLIP 列表/通知位移与背景退场（recede）协调。
// 零第三方动画依赖，全部基于原生 CSS linear()、Web Animations API 与自定义属性。

import { useEffect } from 'react';
import { create } from 'zustand';

export type MotionKind =
  | 'menu'
  | 'submenu'
  | 'panel'
  | 'preview'
  | 'toolbar'
  | 'tooltip'
  | 'accordion'
  | 'list'
  | 'toast'
  | 'tab';

export interface MotionConfig {
  // 2a Menu / dropdown / popover
  menuSquash: number; // default 0.86 (0.5 - 1)
  menuOffset: number; // default 6 px (0 - 24)
  menuBounceY1: number; // default 1.45 (1 - 2.2)
  menuSpeed: number; // default 1 (0.5 - 2)

  // 2b Submenu
  submenuSquash: number; // default 0.88 (0.5 - 1)
  submenuOffset: number; // default 8 px (0 - 24)
  submenuBounceY1: number; // default 1.45 (1 - 2.2)
  submenuSpeed: number; // default 1 (0.5 - 2)

  // 2c Centred panel / palette / dialog
  panelScale: number; // default 0.94 (0.6 - 1)
  panelDampingRatio: number; // default 0.68 (0.35 - 1)
  panelSpeed: number; // default 1 (0.5 - 2)

  // 2d Click-opened window / preview / lightbox
  previewScale: number; // default 0.78 (0.5 - 1)
  previewDamping: number; // default 26 at stiffness 600 (16 - 50)
  previewSpeed: number; // default 1 (0.5 - 2)

  // 2e Floating toolbar over content
  toolbarLag: number; // default 30 ms (0 - 120)
  toolbarSlide: number; // default 10 px (0 - 40)
  toolbarSpeed: number; // default 1 (0.5 - 2)

  // 2f Tooltip & hover card
  tooltipDuration: number; // default 140 ms (60 - 320)
  tooltipOffset: number; // default 4 px (0 - 16)
  tooltipStagger: number; // default 0 ms (0 - 60)
  tooltipSpeed: number; // default 1 (0.5 - 2)

  // 2g Accordion / expanding section
  accordionDuration: number; // default 280 ms (120 - 500)
  accordionOffset: number; // default 6 px (0 - 24)
  accordionStagger: number; // default 40 ms (0 - 100)
  accordionSpeed: number; // default 1 (0.5 - 2)

  // 2h List / grid / cards
  listDuration: number; // default 240 ms (120 - 480)
  listOffset: number; // default 8 px (0 - 24)
  listStagger: number; // default 30 ms (0 - 80)
  listSpeed: number; // default 1 (0.5 - 2)

  // 2i Toast / banner
  toastDuration: number; // default 460 ms (200 - 700)
  toastOffset: number; // default 12 px (0 - 32)
  toastStagger: number; // default 30 ms (0 - 80)
  toastSpeed: number; // default 1 (0.5 - 2)

  // 2j Tab panel / sheet / drawer / page change
  tabDuration: number; // default 240 ms (120 - 480)
  tabOffset: number; // default 8 px (0 - 24)
  tabStagger: number; // default 25 ms (0 - 80)
  tabSpeed: number; // default 1 (0.5 - 2)
}

/** Apple macOS 原生流体弹性预设（默认）：紧绷克制的阻尼弹簧、轻盈微回弹、更短落位与丝滑跟手节奏 */
export const MOTION_MACOS_PRESET: MotionConfig = {
  menuSquash: 0.94,
  menuOffset: 4,
  menuBounceY1: 1.14,
  menuSpeed: 0.78,

  submenuSquash: 0.95,
  submenuOffset: 5,
  submenuBounceY1: 1.12,
  submenuSpeed: 0.78,

  panelScale: 0.96,
  panelDampingRatio: 0.82,
  panelSpeed: 0.95,

  previewScale: 0.86,
  previewDamping: 34,
  previewSpeed: 0.92,

  toolbarLag: 20,
  toolbarSlide: 6,
  toolbarSpeed: 0.9,

  tooltipDuration: 130,
  tooltipOffset: 3,
  tooltipStagger: 0,
  tooltipSpeed: 1,

  accordionDuration: 250,
  accordionOffset: 5,
  accordionStagger: 30,
  accordionSpeed: 1,

  listDuration: 220,
  listOffset: 6,
  listStagger: 24,
  listSpeed: 1,

  toastDuration: 380,
  toastOffset: 10,
  toastStagger: 24,
  toastSpeed: 1,

  tabDuration: 210,
  tabOffset: 6,
  tabStagger: 20,
  tabSpeed: 1,
};

/** 全局默认动效配置：默认启用 Apple macOS 原生流体弹性 */
export const MOTION_DEFAULTS: MotionConfig = { ...MOTION_MACOS_PRESET };

/** 活力弹跳预设（供开发者面板切换对比：更强挤压形变与明显回弹过冲） */
export const MOTION_EXPRESSIVE_PRESET: MotionConfig = {
  menuSquash: 0.86,
  menuOffset: 6,
  menuBounceY1: 1.45,
  menuSpeed: 1,

  submenuSquash: 0.88,
  submenuOffset: 8,
  submenuBounceY1: 1.45,
  submenuSpeed: 1,

  panelScale: 0.94,
  panelDampingRatio: 0.68,
  panelSpeed: 1,

  previewScale: 0.78,
  previewDamping: 26,
  previewSpeed: 1,

  toolbarLag: 30,
  toolbarSlide: 10,
  toolbarSpeed: 1,

  tooltipDuration: 140,
  tooltipOffset: 4,
  tooltipStagger: 0,
  tooltipSpeed: 1,

  accordionDuration: 280,
  accordionOffset: 6,
  accordionStagger: 40,
  accordionSpeed: 1,

  listDuration: 240,
  listOffset: 8,
  listStagger: 30,
  listSpeed: 1,

  toastDuration: 460,
  toastOffset: 12,
  toastStagger: 30,
  toastSpeed: 1,

  tabDuration: 240,
  tabOffset: 8,
  tabStagger: 25,
  tabSpeed: 1,
};

export interface AppleSpringSpec {
  /** 感知落位时长（秒，WWDC23 Session 10158） */
  duration: number;
  /** 弹跳度 [-1, 1]：0 为临界阻尼无回弹（smooth），0.15 为轻弹（snappy），0.28–0.30 为活力回弹（bouncy） */
  bounce: number;
}

export const APPLE_SPRING_SMOOTH: AppleSpringSpec = { duration: 0.35, bounce: 0 };
export const APPLE_SPRING_SNAPPY: AppleSpringSpec = { duration: 0.28, bounce: 0.15 };
export const APPLE_SPRING_BOUNCY: AppleSpringSpec = { duration: 0.42, bounce: 0.28 };

/** 将 WWDC23 `Spring(duration:bounce:)` 参数换算为物理质量-刚度-阻尼常数 */
export function appleSpringParams(durationSec: number, bounce: number): {
  mass: number;
  stiffness: number;
  damping: number;
  dampingRatio: number;
} {
  const d = Math.max(0.05, durationSec);
  const b = Math.max(-0.95, Math.min(0.95, bounce));
  const mass = 1;
  const stiffness = (4 * Math.PI * Math.PI * mass) / (d * d);
  const dampingRatio = b >= 0 ? 1 - b : 1 / (1 + b);
  const damping = 2 * dampingRatio * Math.sqrt(stiffness * mass);
  return { mass, stiffness, damping, dampingRatio };
}

/** 将 WWDC23 `Spring(duration:bounce:)` 采样为可运行在合成线程的 CSS `linear()` 曲线 */
export function sampleAppleSpring(durationSec: number, bounce: number, samples = 30): CurveSample {
  const { stiffness, damping, mass } = appleSpringParams(durationSec, bounce);
  return sampleSpringFromStiffness(stiffness, damping, mass, samples);
}

/** WWDC18 Fluid Interfaces 惯性速度投影：由松手速度（px/s）与减速率（默认 macOS 桌面 0.996）计算滑行落点位移 */
export function projectVelocity(velocityPxPerSec: number, decelerationRate = 0.996): number {
  const r = Math.max(0.5, Math.min(0.9999, decelerationRate));
  return (velocityPxPerSec / 1000) * (r / (1 - r));
}

/** WWDC18 Fluid Interfaces 越界橡皮筋阻尼函数（系统常数 c = 0.55） */
export function rubberBandOffset(overshootPx: number, dimensionPx: number, c = 0.55): number {
  if (dimensionPx <= 0 || overshootPx === 0) return 0;
  const sign = overshootPx < 0 ? -1 : 1;
  const x = Math.abs(overshootPx);
  return sign * (1 - 1 / ((x * c) / dimensionPx + 1)) * dimensionPx;
}

export const KIND_KEYS: Record<MotionKind, (keyof MotionConfig)[]> = {
  menu: ['menuSquash', 'menuOffset', 'menuBounceY1', 'menuSpeed'],
  submenu: ['submenuSquash', 'submenuOffset', 'submenuBounceY1', 'submenuSpeed'],
  panel: ['panelScale', 'panelDampingRatio', 'panelSpeed'],
  preview: ['previewScale', 'previewDamping', 'previewSpeed'],
  toolbar: ['toolbarLag', 'toolbarSlide', 'toolbarSpeed'],
  tooltip: ['tooltipDuration', 'tooltipOffset', 'tooltipStagger', 'tooltipSpeed'],
  accordion: ['accordionDuration', 'accordionOffset', 'accordionStagger', 'accordionSpeed'],
  list: ['listDuration', 'listOffset', 'listStagger', 'listSpeed'],
  toast: ['toastDuration', 'toastOffset', 'toastStagger', 'toastSpeed'],
  tab: ['tabDuration', 'tabOffset', 'tabStagger', 'tabSpeed'],
};

export const PANEL_DEFAULT_LINEAR =
  'linear(0, 0.0617, 0.2047, 0.3798, 0.5541, 0.708, 0.8325, 0.9253, 0.9888, 1.0278, 1.0478, 1.0542, 1.0518, 1.0446, 1.0352, 1.0256, 1.0171, 1.01, 1.0047, 1.0011, 1)';

export interface CurveSample {
  /** CSS easing string (`cubic-bezier(...)` or `linear(...)`) */
  css: string;
  /** Duration in milliseconds */
  durationMs: number;
  /** Peak overshoot above 1.0 in percent (0 when monotonic) */
  overshootPct: number;
  /** Time of peak overshoot in milliseconds (0 when no overshoot) */
  peakMs: number;
  /** Peak value reached (>= 1.0) */
  peakValue: number;
  /** Normalized progress points for SVG curve plotting */
  points: { t: number; v: number }[];
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** Sample a cubic-bezier(x1, y1, x2, y2) curve and compute exact peak overshoot and peak time. */
export function sampleCubicBezier(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  durationMs: number,
  samples = 60,
): CurveSample {
  const bx = (u: number) => 3 * (1 - u) * (1 - u) * u * x1 + 3 * (1 - u) * u * u * x2 + u * u * u;
  const by = (u: number) => 3 * (1 - u) * (1 - u) * u * y1 + 3 * (1 - u) * u * u * y2 + u * u * u;

  const points: { t: number; v: number }[] = [];
  let peakValue = 1;
  let peakT = 0;

  for (let i = 0; i <= samples; i++) {
    const u = i / samples;
    const t = bx(u);
    const v = by(u);
    points.push({ t, v });
    if (v > peakValue) {
      peakValue = v;
      peakT = t;
    }
  }

  // Refine analytical peak for y2 === 1 (used by menu/submenu bounce curves)
  if (y1 > 1 && Math.abs(y2 - 1) < 1e-6) {
    const a = 3 * y1 - 2;
    const b = 2 - 4 * y1;
    const c = y1;
    const disc = b * b - 4 * a * c;
    if (disc >= 0 && Math.abs(a) > 1e-6) {
      const uPeak = (-b - Math.sqrt(disc)) / (2 * a);
      if (uPeak > 0 && uPeak < 1) {
        const vPeak = by(uPeak);
        if (vPeak > peakValue) {
          peakValue = vPeak;
          peakT = bx(uPeak);
        }
      }
    }
  }

  const overshootPct = peakValue > 1.0005 ? (peakValue - 1) * 100 : 0;
  return {
    css: `cubic-bezier(${round4(x1)}, ${round4(y1)}, ${round4(x2)}, ${round4(y2)})`,
    durationMs,
    overshootPct,
    peakMs: overshootPct > 0 ? Math.round(peakT * durationMs) : 0,
    peakValue,
    points,
  };
}

/** Analytical step response of a 2nd-order spring parameterized by damping ratio ζ and duration T. */
export function sampleSpringFromRatio(dampingRatio: number, durationMs: number, samples = 20): CurveSample {
  const zeta = Math.max(0.35, Math.min(1, dampingRatio));
  // Reference natural frequency chosen so default ζ=0.68 matches the exact 180ms 2c preset (peak at ~55%, +5.42%).
  const wnT = 7.72;
  const evalAt = (u: number): number => {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    const wt = wnT * u;
    if (zeta >= 0.999) {
      return 1 - (1 + wt) * Math.exp(-wt);
    }
    const wdRatio = Math.sqrt(1 - zeta * zeta);
    const wdT = wt * wdRatio;
    return 1 - Math.exp(-zeta * wt) * (Math.cos(wdT) + (zeta / wdRatio) * Math.sin(wdT));
  };

  // Match the exact default string when ζ=0.68
  const isExactDefault = Math.abs(zeta - 0.68) < 1e-4 && Math.abs(durationMs - 180) < 1e-3;
  const stops: number[] = [];
  const points: { t: number; v: number }[] = [];
  let peakValue = 1;
  let peakT = 0;

  for (let i = 0; i <= samples; i++) {
    const u = i / samples;
    const v = i === 0 ? 0 : i === samples ? 1 : evalAt(u);
    stops.push(round4(v));
  }
  const plotCount = 60;
  for (let i = 0; i <= plotCount; i++) {
    const u = i / plotCount;
    const v = i === 0 ? 0 : i === plotCount ? 1 : evalAt(u);
    points.push({ t: u, v });
    if (v > peakValue) {
      peakValue = v;
      peakT = u;
    }
  }
  if (zeta < 0.999) {
    const wdRatio = Math.sqrt(1 - zeta * zeta);
    const uPeak = Math.PI / (wnT * wdRatio);
    if (uPeak > 0 && uPeak < 1) {
      const vPeak = evalAt(uPeak);
      if (vPeak > peakValue) {
        peakValue = vPeak;
        peakT = uPeak;
      }
    }
  }

  const overshootPct = peakValue > 1.0005 ? (peakValue - 1) * 100 : 0;
  return {
    css: isExactDefault ? PANEL_DEFAULT_LINEAR : `linear(${stops.join(', ')})`,
    durationMs,
    overshootPct,
    peakMs: overshootPct > 0 ? Math.round(peakT * durationMs) : 0,
    peakValue,
    points,
  };
}

/** Analytical step response of a spring parameterized by stiffness k, damping c, mass m (default 1). */
export function sampleSpringFromStiffness(
  stiffness: number,
  damping: number,
  mass = 1,
  samples = 32,
  overrideDurationMs?: number,
): CurveSample {
  const wn = Math.sqrt(stiffness / mass);
  const zeta = damping / (2 * Math.sqrt(stiffness * mass));
  // Estimate 0.15% settling time (e.g. k=600, c=26 -> ~540ms; k=600, c=30 -> ~460ms; k=640, c=38 -> ~380ms)
  const decayRate = zeta < 1 ? zeta * wn : wn * (zeta - Math.sqrt(Math.max(0, zeta * zeta - 1)));
  const autoDurationSec = Math.max(0.22, Math.min(0.95, 7.0 / Math.max(4, decayRate)));
  const durationSec = overrideDurationMs ? overrideDurationMs / 1000 : autoDurationSec;
  const durationMs = Math.round(durationSec * 1000);

  const evalAt = (tSec: number): number => {
    if (tSec <= 0) return 0;
    if (zeta < 0.999) {
      const wd = wn * Math.sqrt(1 - zeta * zeta);
      return 1 - Math.exp(-zeta * wn * tSec) * (Math.cos(wd * tSec) + (zeta / Math.sqrt(1 - zeta * zeta)) * Math.sin(wd * tSec));
    }
    if (Math.abs(zeta - 1) <= 0.001) {
      return 1 - (1 + wn * tSec) * Math.exp(-wn * tSec);
    }
    const r = wn * Math.sqrt(zeta * zeta - 1);
    const s1 = -zeta * wn + r;
    const s2 = -zeta * wn - r;
    return 1 + (s2 * Math.exp(s1 * tSec) - s1 * Math.exp(s2 * tSec)) / (s1 - s2);
  };

  const stops: number[] = [];
  for (let i = 0; i <= samples; i++) {
    const u = i / samples;
    const v = i === 0 ? 0 : i === samples ? 1 : evalAt(u * durationSec);
    stops.push(round4(v));
  }

  const points: { t: number; v: number }[] = [];
  let peakValue = 1;
  let peakT = 0;
  const plotCount = 60;
  for (let i = 0; i <= plotCount; i++) {
    const u = i / plotCount;
    const v = i === 0 ? 0 : i === plotCount ? 1 : evalAt(u * durationSec);
    points.push({ t: u, v });
    if (v > peakValue) {
      peakValue = v;
      peakT = u;
    }
  }
  if (zeta < 0.999) {
    const wd = wn * Math.sqrt(1 - zeta * zeta);
    const tPeakSec = Math.PI / wd;
    if (tPeakSec > 0 && tPeakSec < durationSec) {
      const vPeak = evalAt(tPeakSec);
      if (vPeak > peakValue) {
        peakValue = vPeak;
        peakT = tPeakSec / durationSec;
      }
    }
  }

  const overshootPct = peakValue > 1.0005 ? (peakValue - 1) * 100 : 0;
  return {
    css: `linear(${stops.join(', ')})`,
    durationMs,
    overshootPct,
    peakMs: overshootPct > 0 ? Math.round(peakT * durationMs) : 0,
    peakValue,
    points,
  };
}

/** Compute the active curve sample for any MotionKind (used both by token sync and live Tuning Panel graph). */
export function getCurveForKind(kind: MotionKind, cfg: MotionConfig, playbackRate: 1 | 0.25 = 1): CurveSample {
  const scale = (speed: number) => speed / playbackRate;
  switch (kind) {
    case 'menu':
      return sampleCubicBezier(0.2, cfg.menuBounceY1, 0.35, 1, Math.round(360 * scale(cfg.menuSpeed)));
    case 'submenu':
      return sampleCubicBezier(0.2, cfg.submenuBounceY1, 0.35, 1, Math.round(360 * scale(cfg.submenuSpeed)));
    case 'panel':
      return sampleSpringFromRatio(cfg.panelDampingRatio, Math.round(180 * scale(cfg.panelSpeed)));
    case 'preview': {
      const base = sampleSpringFromStiffness(600, cfg.previewDamping, 1, 32);
      const scaledDur = Math.round(base.durationMs * scale(cfg.previewSpeed));
      return {
        ...base,
        durationMs: scaledDur,
        peakMs: base.peakMs > 0 ? Math.round(base.peakMs * scale(cfg.previewSpeed)) : 0,
      };
    }
    case 'toolbar':
      return sampleCubicBezier(0.22, 1, 0.36, 1, Math.round(280 * scale(cfg.toolbarSpeed)));
    case 'tooltip':
      return sampleCubicBezier(0.22, 1, 0.36, 1, Math.round(cfg.tooltipDuration * scale(cfg.tooltipSpeed)));
    case 'accordion':
      return sampleCubicBezier(0.22, 1, 0.36, 1, Math.round(cfg.accordionDuration * scale(cfg.accordionSpeed)));
    case 'list':
      return sampleCubicBezier(0.22, 1, 0.36, 1, Math.round(cfg.listDuration * scale(cfg.listSpeed)));
    case 'toast': {
      const dur = Math.round(cfg.toastDuration * scale(cfg.toastSpeed));
      return sampleSpringFromStiffness(600, 36, 1, 30, dur);
    }
    case 'tab':
      return sampleCubicBezier(0.22, 1, 0.36, 1, Math.round(cfg.tabDuration * scale(cfg.tabSpeed)));
  }
}

/** Build the complete map of `--cn-m-*` CSS custom properties from the current config and playback speed. */
export function buildMotionTokenMap(cfg: MotionConfig, playbackRate: 1 | 0.25 = 1): Record<string, string> {
  const s = (speed: number) => speed / playbackRate;
  const ms = (base: number, speed: number) => `${Math.max(1, Math.round(base * s(speed)))}ms`;

  // Menu (2a)
  const menuCross = round4(1 - (1 - cfg.menuSquash) * (0.04 / 0.14));
  const menuCurve = sampleCubicBezier(0.2, cfg.menuBounceY1, 0.35, 1, 360);

  // Submenu (2b)
  const subCross = round4(1 - (1 - cfg.submenuSquash) * (0.02 / 0.12));
  const subCurve = sampleCubicBezier(0.2, cfg.submenuBounceY1, 0.35, 1, 360);

  // Panel (2c)
  const panelCurve = sampleSpringFromRatio(cfg.panelDampingRatio, 180);

  // Preview (2d)
  const previewCurve = sampleSpringFromStiffness(600, cfg.previewDamping, 1, 32);
  const previewBtnCurve = sampleSpringFromStiffness(640, 38, 1, 24);

  // Toast (2i) — macOS 原生紧绷阻尼弹簧（k=600, c=36, ζ≈0.735, ~3.3% 轻弹落位）
  const toastCurve = sampleSpringFromStiffness(600, 36, 1, 30, cfg.toastDuration);

  // Toolbar (2e)
  const contentLag = Math.round((cfg.toolbarLag * 2) / 3);

  return {
    '--cn-m-playback': String(playbackRate),
    '--cn-m-ease-out': 'cubic-bezier(0.22, 1, 0.36, 1)',
    '--cn-m-ease-recede': 'cubic-bezier(0.2, 0.9, 0.1, 1)',
    '--cn-m-ease-exit': 'cubic-bezier(0.4, 0, 1, 1)',
    '--cn-m-recede-dur': ms(360, cfg.panelSpeed),
    '--cn-m-recede-scale': '0.95',
    '--cn-m-recede-blur': '4px',

    // 2a Menu
    '--cn-m-menu-squash-y': String(round4(cfg.menuSquash)),
    '--cn-m-menu-squash-x': String(menuCross),
    '--cn-m-menu-offset': `${cfg.menuOffset}px`,
    '--cn-m-menu-curve': menuCurve.css,
    '--cn-m-menu-dur': ms(360, cfg.menuSpeed),
    '--cn-m-menu-op-dur': ms(170, cfg.menuSpeed),
    '--cn-m-menu-exit-dur': ms(150, cfg.menuSpeed),
    '--cn-m-menu-content-lag': ms(24, cfg.menuSpeed),

    // 2b Submenu
    '--cn-m-submenu-squash-x': String(round4(cfg.submenuSquash)),
    '--cn-m-submenu-squash-y': String(subCross),
    '--cn-m-submenu-offset': `${cfg.submenuOffset}px`,
    '--cn-m-submenu-curve': subCurve.css,
    '--cn-m-submenu-dur': ms(360, cfg.submenuSpeed),
    '--cn-m-submenu-op-dur': ms(170, cfg.submenuSpeed),
    '--cn-m-submenu-exit-dur': ms(150, cfg.submenuSpeed),

    // 2c Panel / Palette / Dialog
    '--cn-m-panel-scale': String(round4(cfg.panelScale)),
    '--cn-m-panel-offset': '8px',
    '--cn-m-panel-curve': panelCurve.css,
    '--cn-m-panel-fallback-curve': 'cubic-bezier(0.18, 1.32, 0.32, 1)',
    '--cn-m-panel-dur': ms(180, cfg.panelSpeed),
    '--cn-m-panel-op-dur': ms(80, cfg.panelSpeed),
    '--cn-m-panel-exit-dur': ms(150, cfg.panelSpeed),

    // 2d Preview / Lightbox
    '--cn-m-preview-scale': String(round4(cfg.previewScale)),
    '--cn-m-preview-curve': previewCurve.css,
    '--cn-m-preview-dur': ms(previewCurve.durationMs, cfg.previewSpeed),
    '--cn-m-preview-op-dur': ms(110, cfg.previewSpeed),
    '--cn-m-preview-exit-dur': ms(150, cfg.previewSpeed),
    '--cn-m-preview-btn-lag': ms(60, cfg.previewSpeed),
    '--cn-m-preview-btn-dur': ms(previewBtnCurve.durationMs, cfg.previewSpeed),
    '--cn-m-preview-btn-curve': previewBtnCurve.css,

    // 2e Floating toolbar
    '--cn-m-toolbar-fade-dur': ms(140, cfg.toolbarSpeed),
    '--cn-m-toolbar-settle-dur': ms(160, cfg.toolbarSpeed),
    '--cn-m-toolbar-widen-dur': ms(240, cfg.toolbarSpeed),
    '--cn-m-toolbar-content-dur': ms(260, cfg.toolbarSpeed),
    '--cn-m-toolbar-content-lag': ms(contentLag, cfg.toolbarSpeed),
    '--cn-m-toolbar-btn-dur': ms(280, cfg.toolbarSpeed),
    '--cn-m-toolbar-btn-lag': ms(cfg.toolbarLag, cfg.toolbarSpeed),
    '--cn-m-toolbar-slide': `${cfg.toolbarSlide}px`,
    '--cn-m-toolbar-exit-dur': ms(140, cfg.toolbarSpeed),

    // 2f Tooltip
    '--cn-m-tooltip-dur': ms(cfg.tooltipDuration, cfg.tooltipSpeed),
    '--cn-m-tooltip-op-dur': ms(Math.round((cfg.tooltipDuration * 100) / 140), cfg.tooltipSpeed),
    '--cn-m-tooltip-offset': `${cfg.tooltipOffset}px`,
    '--cn-m-tooltip-exit-dur': ms(120, cfg.tooltipSpeed),

    // 2g Accordion
    '--cn-m-accordion-dur': ms(cfg.accordionDuration, cfg.accordionSpeed),
    '--cn-m-accordion-close-dur': ms(Math.round((cfg.accordionDuration * 200) / 280), cfg.accordionSpeed),
    '--cn-m-accordion-offset': `${cfg.accordionOffset}px`,
    '--cn-m-accordion-lag': ms(cfg.accordionStagger, cfg.accordionSpeed),

    // 2h List / Grid / Cards
    '--cn-m-list-dur': ms(cfg.listDuration, cfg.listSpeed),
    '--cn-m-list-op-dur': ms(Math.round(cfg.listDuration * 0.65), cfg.listSpeed),
    '--cn-m-list-offset': `${cfg.listOffset}px`,
    '--cn-m-list-stagger': ms(cfg.listStagger, cfg.listSpeed),
    '--cn-m-list-exit-dur': ms(150, cfg.listSpeed),

    // 2i Toast / Banner
    '--cn-m-toast-dur': ms(cfg.toastDuration, cfg.toastSpeed),
    '--cn-m-toast-op-dur': ms(140, cfg.toastSpeed),
    '--cn-m-toast-offset': `${cfg.toastOffset}px`,
    '--cn-m-toast-stagger': ms(cfg.toastStagger, cfg.toastSpeed),
    '--cn-m-toast-curve': toastCurve.css,
    '--cn-m-toast-exit-dur': ms(150, cfg.toastSpeed),

    // 2j Tab / Sheet / Drawer / Route
    '--cn-m-tab-dur': ms(cfg.tabDuration, cfg.tabSpeed),
    '--cn-m-tab-op-dur': ms(Math.round((cfg.tabDuration * 160) / 240), cfg.tabSpeed),
    '--cn-m-tab-out-dur': ms(Math.round(cfg.tabDuration * 0.5), cfg.tabSpeed),
    '--cn-m-tab-offset': `${cfg.tabOffset}px`,
    '--cn-m-tab-lag': ms(cfg.tabStagger, cfg.tabSpeed),
    '--cn-m-sheet-dur': ms(Math.max(240, Math.round(cfg.tabDuration * 1.15)), cfg.tabSpeed),
    '--cn-m-sheet-exit-dur': ms(160, cfg.tabSpeed),
  };
}

/** Apply all `--cn-m-*` custom properties to `:root`. */
export function applyMotionTokens(cfg: MotionConfig, playbackRate: 1 | 0.25 = 1): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const map = buildMotionTokenMap(cfg, playbackRate);
  for (const [k, v] of Object.entries(map)) {
    root.style.setProperty(k, v);
  }
}

/** Format the current motion settings as ClipFlow's `:root` CSS tokens for copy-pasting into `tokens.css`. */
export function formatMotionTokensCss(cfg: MotionConfig): string {
  const map = buildMotionTokenMap(cfg, 1);
  const lines = Object.entries(map)
    .filter(([k]) => k !== '--cn-m-playback')
    .map(([k, v]) => `  ${k}: ${v};`);
  return `:root {\n${lines.join('\n')}\n}`;
}

const STORAGE_CONFIG_KEY = 'clipflow:motion-config:v2';
const STORAGE_DEV_PANEL_KEY = 'clipflow:motion-dev-panel:v1';

function loadSavedConfig(): MotionConfig {
  if (typeof window === 'undefined') return { ...MOTION_DEFAULTS };
  try {
    const raw = window.localStorage.getItem(STORAGE_CONFIG_KEY);
    if (!raw) return { ...MOTION_DEFAULTS };
    const parsed = JSON.parse(raw) as Partial<MotionConfig>;
    return { ...MOTION_DEFAULTS, ...parsed };
  } catch {
    return { ...MOTION_DEFAULTS };
  }
}

export const isDevBuild = Boolean((import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV);

function loadDevPanelEnabled(): boolean {
  if (typeof window === 'undefined') return isDevBuild;
  try {
    const raw = window.localStorage.getItem(STORAGE_DEV_PANEL_KEY);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
    // ignore
  }
  return isDevBuild;
}

interface MotionStoreState {
  config: MotionConfig;
  playbackRate: 1 | 0.25;
  /** Whether the floating tuning panel / pill is enabled (defaults to true in DEV, toggleable in Developer Settings). */
  devPanelEnabled: boolean;
  /** Whether the floating tuning panel is currently expanded (vs collapsed pill). */
  panelExpanded: boolean;
  activeKind: MotionKind;
  replayTick: number;
  setParam: <K extends keyof MotionConfig>(key: K, value: MotionConfig[K]) => void;
  setPlaybackRate: (rate: 1 | 0.25) => void;
  setDevPanelEnabled: (enabled: boolean) => void;
  setPanelExpanded: (expanded: boolean) => void;
  setActiveKind: (kind: MotionKind) => void;
  resetKind: (kind: MotionKind) => void;
  applyPreset: (preset: 'macos' | 'expressive') => void;
  resetAll: () => void;
  triggerReplay: () => void;
  syncFromStorage: () => void;
}

export const useMotionStore = create<MotionStoreState>((set, get) => ({
  config: loadSavedConfig(),
  playbackRate: 1,
  devPanelEnabled: loadDevPanelEnabled(),
  panelExpanded: false,
  activeKind: 'menu',
  replayTick: 0,

  setParam: (key, value) => {
    const next = { ...get().config, [key]: value };
    set({ config: next });
    applyMotionTokens(next, get().playbackRate);
    try {
      window.localStorage.setItem(STORAGE_CONFIG_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  },

  setPlaybackRate: (rate) => {
    set({ playbackRate: rate });
    applyMotionTokens(get().config, rate);
  },

  setDevPanelEnabled: (enabled) => {
    set({ devPanelEnabled: enabled, panelExpanded: enabled ? get().panelExpanded : false });
    try {
      window.localStorage.setItem(STORAGE_DEV_PANEL_KEY, String(enabled));
    } catch {
      // ignore
    }
  },

  setPanelExpanded: (expanded) => set({ panelExpanded: expanded }),

  setActiveKind: (kind) => set({ activeKind: kind }),

  resetKind: (kind) => {
    const next = { ...get().config };
    for (const key of KIND_KEYS[kind]) {
      (next as Record<string, number>)[key] = MOTION_DEFAULTS[key];
    }
    set({ config: next });
    applyMotionTokens(next, get().playbackRate);
    try {
      window.localStorage.setItem(STORAGE_CONFIG_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  },

  applyPreset: (preset) => {
    const next = preset === 'expressive' ? { ...MOTION_EXPRESSIVE_PRESET } : { ...MOTION_MACOS_PRESET };
    set({ config: next });
    applyMotionTokens(next, get().playbackRate);
    try {
      window.localStorage.setItem(STORAGE_CONFIG_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  },

  resetAll: () => {
    const next = { ...MOTION_DEFAULTS };
    set({ config: next, playbackRate: 1 });
    applyMotionTokens(next, 1);
    try {
      window.localStorage.removeItem(STORAGE_CONFIG_KEY);
    } catch {
      // ignore
    }
  },

  triggerReplay: () => set((s) => ({ replayTick: s.replayTick + 1 })),

  syncFromStorage: () => {
    const cfg = loadSavedConfig();
    const enabled = loadDevPanelEnabled();
    set({ config: cfg, devPanelEnabled: enabled });
    applyMotionTokens(cfg, get().playbackRate);
  },
}));

export function isKindModified(kind: MotionKind, cfg: MotionConfig): boolean {
  return KIND_KEYS[kind].some((k) => Math.abs(cfg[k] - MOTION_DEFAULTS[k]) > 1e-4);
}

let motionSynced = false;
/** Call once on window boot so every Tauri window receives live motion tokens and cross-window updates. */
export function initMotionSync(): void {
  const { config, playbackRate } = useMotionStore.getState();
  // 默认 macOS 令牌已静态内嵌在 tokens.css 中，无自定义覆盖时启动期零数值求解、零 :root 样式写入
  let hasCustomConfig = false;
  if (typeof window !== 'undefined') {
    try {
      hasCustomConfig = Boolean(window.localStorage.getItem(STORAGE_CONFIG_KEY));
    } catch {
      hasCustomConfig = false;
    }
  }
  if (hasCustomConfig || playbackRate !== 1) {
    applyMotionTokens(config, playbackRate);
  }
  if (motionSynced || typeof window === 'undefined') return;
  motionSynced = true;
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_CONFIG_KEY || e.key === STORAGE_DEV_PANEL_KEY) {
      useMotionStore.getState().syncFromStorage();
    }
  });
}

// ───────────────────────── Reduced Motion & Helpers ─────────────────────────

export function isReducedMotion(): boolean {
  if (typeof window === 'undefined') return false;
  if (document.documentElement.dataset.reducedMotion === 'true') return true;
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

/** Stagger delay capped at `cap` (default 8) items; returns 0 under reduced motion. */
export function staggerDelayMs(index: number, stepMs = 30, cap = 8): number {
  if (isReducedMotion()) return 0;
  return Math.min(Math.max(0, index), cap) * stepMs;
}

/** Compute a clamped `transform-origin` in pixels relative to an element's bounding rect. */
export function getClampedClickOrigin(rect: DOMRect, clientX?: number | null, clientY?: number | null): string {
  if (clientX == null || clientY == null || rect.width <= 0 || rect.height <= 0) {
    return 'center center';
  }
  const x = Math.max(0, Math.min(rect.width, clientX - rect.left));
  const y = Math.max(0, Math.min(rect.height, clientY - rect.top));
  return `${Math.round(x)}px ${Math.round(y)}px`;
}

// ───────────────────────── Backdrop Recede (Principle 1d) ─────────────────────────

let recedeCount = 0;

export function pushRecede(): void {
  recedeCount += 1;
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.receded = 'true';
  }
}

export function popRecede(): void {
  recedeCount = Math.max(0, recedeCount - 1);
  if (typeof document !== 'undefined' && recedeCount === 0) {
    delete document.documentElement.dataset.receded;
  }
}

export function useRecedeBackdrop(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    pushRecede();
    return () => popRecede();
  }, [active]);
}

// ───────────────────────── Shortcut Latency Guard (Preset 2c) ─────────────────────────

let lastShortcutTriggerAt = 0;

export function markShortcutTriggered(at = performance.now()): void {
  lastShortcutTriggerAt = at;
}

/** Returns true when more than `thresholdMs` (default 280ms) elapsed since the shortcut trigger. */
export function shouldSkipSlowEntrance(triggeredAt?: number | null, thresholdMs = 280): boolean {
  const ref = triggeredAt ?? lastShortcutTriggerAt;
  if (!ref) return false;
  return performance.now() - ref > thresholdMs;
}

// ───────────────────────── WAAPI Additive Entrance & FLIP ─────────────────────────

const activeAnimations = new WeakMap<Element, Animation[]>();

export function cancelElementMotion(el: Element): void {
  const prev = activeAnimations.get(el);
  if (prev) {
    for (const a of prev) {
      try {
        a.cancel();
      } catch {
        // ignore
      }
    }
    activeAnimations.delete(el);
  }
}

/**
 * Play a WAAPI entrance (optionally with `composite: 'add'` so elements already positioned
 * with `transform: translate(...)` land cleanly), clearing `will-change` when finished.
 *
 * When `composite: 'add'` is combined with `opacity` keyframes, `opacity` is split into a
 * separate `composite: 'replace'` track so it genuinely fades from 0 -> 1 instead of adding
 * onto the element's resting `opacity: 1` (which would clamp to 1 throughout).
 * Defaults to `fill: 'backwards'` so staggered items stay hidden during their delay without
 * locking final `:hover` / `:active` states once finished.
 */
export function playEntranceAnimation(
  el: HTMLElement | null,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions & { reducedOpacityDuration?: number },
): Animation | null {
  if (!el || typeof el.animate !== 'function') return null;
  cancelElementMotion(el);

  const reduced = isReducedMotion();
  const baseDelay = typeof options.delay === 'number' ? options.delay : 0;

  if (reduced) {
    el.style.willChange = 'opacity';
    const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: options.reducedOpacityDuration ?? 100,
      delay: 0,
      easing: 'ease-out',
      fill: 'backwards',
    });
    activeAnimations.set(el, [anim]);
    const cleanup = () => {
      if (el.style.willChange) el.style.willChange = '';
      const list = activeAnimations.get(el);
      if (list) {
        const next = list.filter((a) => a !== anim);
        if (next.length) activeAnimations.set(el, next);
        else activeAnimations.delete(el);
      }
    };
    anim.addEventListener('finish', cleanup, { once: true });
    anim.addEventListener('cancel', cleanup, { once: true });
    return anim;
  }

  const hasOpacity = keyframes.some((kf) => kf.opacity !== undefined);
  const hasOther = keyframes.some((kf) => Object.keys(kf).some((k) => k !== 'opacity' && k !== 'offset' && k !== 'easing' && k !== 'composite'));
  const needsSplit = options.composite === 'add' && hasOpacity && hasOther;

  el.style.willChange = 'transform, opacity';
  const anims: Animation[] = [];

  if (needsSplit) {
    const transformFrames = keyframes.map(({ opacity: _op, ...rest }) => rest);
    const opacityFrames = keyframes.map(({ opacity, offset, easing }) => ({
      ...(opacity !== undefined ? { opacity } : {}),
      ...(offset !== undefined ? { offset } : {}),
      ...(easing !== undefined ? { easing } : {}),
    }));
    const dur = typeof options.duration === 'number' ? options.duration : 240;
    const opDur = Math.max(80, Math.round(dur * 0.58));

    const tAnim = el.animate(transformFrames, {
      fill: 'backwards',
      ...options,
      composite: 'add',
    });
    const oAnim = el.animate(opacityFrames, {
      duration: opDur,
      delay: baseDelay,
      easing: 'ease-out',
      fill: 'backwards',
      composite: 'replace',
    });
    anims.push(tAnim, oAnim);
  } else {
    const anim = el.animate(keyframes, {
      fill: 'backwards',
      ...options,
    });
    anims.push(anim);
  }

  activeAnimations.set(el, anims);

  const trackCleanup = (anim: Animation) => {
    const onDone = () => {
      const list = activeAnimations.get(el);
      if (list) {
        const next = list.filter((a) => a !== anim);
        if (next.length) {
          activeAnimations.set(el, next);
          return;
        }
        activeAnimations.delete(el);
      }
      if (el.style.willChange) el.style.willChange = '';
    };
    anim.addEventListener('finish', onDone, { once: true });
    anim.addEventListener('cancel', onDone, { once: true });
  };
  for (const anim of anims) trackCleanup(anim);
  return anims[0] ?? null;
}

/** Capture current viewport rects keyed by a data attribute (for FLIP stack/list shifts). */
export function captureFlipRects(container: HTMLElement | null, keyAttr = 'data-flip-key'): Map<string, DOMRect> {
  const map = new Map<string, DOMRect>();
  if (!container) return map;
  const nodes = container.querySelectorAll<HTMLElement>(`[${keyAttr}]`);
  nodes.forEach((node) => {
    const key = node.getAttribute(keyAttr);
    if (key) map.set(key, node.getBoundingClientRect());
  });
  return map;
}

/** Animate shifted elements from their previous rects to current rects on a shared spring or easing. */
export function playFlipRects(
  container: HTMLElement | null,
  prevRects: Map<string, DOMRect>,
  opts: { keyAttr?: string; duration?: number; easing?: string },
): void {
  if (!container || prevRects.size === 0 || isReducedMotion()) return;
  const keyAttr = opts.keyAttr ?? 'data-flip-key';
  const duration = opts.duration ?? 380;
  const easing = opts.easing ?? sampleSpringFromStiffness(600, 36, 1, 30, duration).css;

  const nodes = container.querySelectorAll<HTMLElement>(`[${keyAttr}]`);
  nodes.forEach((node) => {
    const key = node.getAttribute(keyAttr);
    if (!key) return;
    const prev = prevRects.get(key);
    if (!prev) return;
    const next = node.getBoundingClientRect();
    const dx = prev.left - next.left;
    const dy = prev.top - next.top;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
    if (typeof node.animate !== 'function') return;

    node.style.willChange = 'transform';
    const anim = node.animate(
      [
        { transform: `translate3d(${dx}px, ${dy}px, 0)` },
        { transform: 'translate3d(0, 0, 0)' },
      ],
      { duration, easing, composite: 'add' },
    );
    const clear = () => {
      node.style.willChange = '';
    };
    anim.addEventListener('finish', clear, { once: true });
    anim.addEventListener('cancel', clear, { once: true });
  });
}

// ───────────────────────── Top-Layer <dialog> Exit Fallback ─────────────────────────

let supportsDiscreteDisplayCache: boolean | undefined;

function canTransitionDisplay(): boolean {
  if (supportsDiscreteDisplayCache !== undefined) return supportsDiscreteDisplayCache;
  if (typeof window === 'undefined' || !window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  void getComputedStyle(probe).display;
  probe.style.display = 'none';
  supportsDiscreteDisplayCache = getComputedStyle(probe).display === 'block';
  probe.remove();
  return supportsDiscreteDisplayCache;
}

export function supportsTopLayerExit(): boolean {
  return typeof window !== 'undefined' && !!window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay();
}

/** Smoothly close a native `<dialog>` with clean exit transition even on WebKit/Safari. */
export async function closeTopLayerDialog(dialog: HTMLDialogElement | null): Promise<void> {
  if (!dialog || !dialog.open) return;
  if (isReducedMotion()) {
    dialog.removeAttribute('data-closing');
    dialog.close();
    return;
  }
  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '');
    const anims = typeof dialog.getAnimations === 'function' ? dialog.getAnimations({ subtree: true }) : [];
    if (anims.length > 0) {
      await Promise.race([
        Promise.allSettled(anims.map((a) => a.finished)),
        new Promise((r) => window.setTimeout(r, 400)),
      ]);
    }
    if (!dialog.hasAttribute('data-closing')) return;
    dialog.removeAttribute('data-closing');
  }
  if (dialog.open) dialog.close();
}
