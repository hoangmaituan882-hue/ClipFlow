// Apple macOS 工业设计风格 3D 等轴测 & 分层线框 SVG 硬件可视化引擎。
// 特点：
// - 全矢量数学精确外包框自动居中（任意 65%/75%/87/104 配列与鼠标组合绝不裁切、绝不遮挡）；
// - 浅色模式呈 macOS 瓷白阳极银工业蓝图质感，深色模式呈深石墨建筑线框 + Apple 蓝电光点亮态；
// - 鼠标采用平滑三次贝塞尔人体工学曲面轮廓（告别低多边形锯齿），支持左右键实时按压高亮；
// - 支持两种视图：`isometric`（等轴测键盘 + 鼠标 + 流动虚线投影预览窗）与 `exploded`（3D 三层悬浮拆解架构）。

import './isometric-svg.css';

import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { HardwareFinish, KeyboardLayoutPreset, MouseShapePreset } from '@/lib/types';

import { getKeyboardLayout, type TklKeySpec } from './tklLayout';

export type IsometricSceneKind =
  | 'hardware'
  | 'capture'
  | 'instant'
  | 'longshot'
  | 'ocr'
  | 'clipboard'
  | 'notes'
  | 'translate'
  | 'ai'
  | 'pin';

export interface IsometricHardwareSvgProps {
  mode: 'isometric' | 'exploded';
  layoutPreset?: KeyboardLayoutPreset;
  keyboardFinish?: HardwareFinish;
  mouseFinish?: HardwareFinish;
  /** 高亮键码集合（W3C KeyboardEvent.code） */
  highlightKeys?: string[];
  listening?: boolean;
  previewScene?: IsometricSceneKind;
  showMouse?: boolean;
  mouseShape?: MouseShapePreset;
  mouseDpi?: number;
  mouseName?: string;
  keyboardName?: string;
  explodedSpread?: boolean;
  interactiveTilt?: boolean;
  pulseKeys?: Set<string>;
  onKeyClick?: (code: string) => void;
}

const COS30 = 0.8660254;
const SIN30 = 0.5;

interface IsoPt {
  x: number;
  y: number;
}

function projIso(x: number, y: number, z = 0): IsoPt {
  return {
    x: (x - y) * COS30,
    y: (x + y) * SIN30 - z,
  };
}

/** 圆角等轴测平行四边形路径 */
function isoRoundedRectPath(
  x: number,
  y: number,
  w: number,
  h: number,
  z: number,
  r: number,
): string {
  const cr = Math.min(r, w * 0.45, h * 0.45);
  const p = (lx: number, ly: number) => projIso(lx, ly, z);

  const a1 = p(x + cr, y);
  const a2 = p(x + w - cr, y);
  const c1 = p(x + w, y);
  const b1 = p(x + w, y + cr);
  const b2 = p(x + w, y + h - cr);
  const c2 = p(x + w, y + h);
  const d1 = p(x + w - cr, y + h);
  const d2 = p(x + cr, y + h);
  const c3 = p(x, y + h);
  const e1 = p(x, y + h - cr);
  const e2 = p(x, y + cr);
  const c4 = p(x, y);

  return [
    `M ${a1.x.toFixed(2)} ${a1.y.toFixed(2)}`,
    `L ${a2.x.toFixed(2)} ${a2.y.toFixed(2)}`,
    `Q ${c1.x.toFixed(2)} ${c1.y.toFixed(2)} ${b1.x.toFixed(2)} ${b1.y.toFixed(2)}`,
    `L ${b2.x.toFixed(2)} ${b2.y.toFixed(2)}`,
    `Q ${c2.x.toFixed(2)} ${c2.y.toFixed(2)} ${d1.x.toFixed(2)} ${d1.y.toFixed(2)}`,
    `L ${d2.x.toFixed(2)} ${d2.y.toFixed(2)}`,
    `Q ${c3.x.toFixed(2)} ${c3.y.toFixed(2)} ${e1.x.toFixed(2)} ${e1.y.toFixed(2)}`,
    `L ${e2.x.toFixed(2)} ${e2.y.toFixed(2)}`,
    `Q ${c4.x.toFixed(2)} ${c4.y.toFixed(2)} ${a1.x.toFixed(2)} ${a1.y.toFixed(2)}`,
    'Z',
  ].join(' ');
}

/** 3D 挤出键帽/底座前侧可见裙边闭合面（支持与圆角顶面严格对齐的圆角切点，避免底座左右尖角探出） */
function isoExtrudeSkirtPath(
  x: number,
  y: number,
  w: number,
  h: number,
  z0: number,
  z1: number,
  r = 0,
): string {
  const cr = Math.min(r, w * 0.45, h * 0.45);
  if (cr <= 0.1) {
    const bl = projIso(x, y + h, z0);
    const bf = projIso(x + w, y + h, z0);
    const br = projIso(x + w, y, z0);
    const tr = projIso(x + w, y, z1);
    const tf = projIso(x + w, y + h, z1);
    const tl = projIso(x, y + h, z1);
    return `M ${bl.x.toFixed(2)} ${bl.y.toFixed(2)} L ${bf.x.toFixed(2)} ${bf.y.toFixed(2)} L ${br.x.toFixed(2)} ${br.y.toFixed(2)} L ${tr.x.toFixed(2)} ${tr.y.toFixed(2)} L ${tf.x.toFixed(2)} ${tf.y.toFixed(2)} L ${tl.x.toFixed(2)} ${tl.y.toFixed(2)} Z`;
  }
  const p = (lx: number, ly: number, z: number) => projIso(lx, ly, z);
  // 从左外切点沿下圆角→前下圆角→右外切点闭合到顶面对应切点，贴合圆角机身轮廓
  const l0 = p(x, y + h - cr, z0);
  const lc0 = p(x, y + h, z0);
  const lb0 = p(x + cr, y + h, z0);
  const fb0 = p(x + w - cr, y + h, z0);
  const fc0 = p(x + w, y + h, z0);
  const fr0 = p(x + w, y + h - cr, z0);
  const rb0 = p(x + w, y + cr, z0);
  const rc0 = p(x + w, y, z0);
  const rt0 = p(x + w - cr, y, z0);

  const rt1 = p(x + w - cr, y, z1);
  const rc1 = p(x + w, y, z1);
  const rb1 = p(x + w, y + cr, z1);
  const fr1 = p(x + w, y + h - cr, z1);
  const fc1 = p(x + w, y + h, z1);
  const fb1 = p(x + w - cr, y + h, z1);
  const lb1 = p(x + cr, y + h, z1);
  const lc1 = p(x, y + h, z1);
  const l1 = p(x, y + h - cr, z1);

  return [
    `M ${l0.x.toFixed(2)} ${l0.y.toFixed(2)}`,
    `Q ${lc0.x.toFixed(2)} ${lc0.y.toFixed(2)} ${lb0.x.toFixed(2)} ${lb0.y.toFixed(2)}`,
    `L ${fb0.x.toFixed(2)} ${fb0.y.toFixed(2)}`,
    `Q ${fc0.x.toFixed(2)} ${fc0.y.toFixed(2)} ${fr0.x.toFixed(2)} ${fr0.y.toFixed(2)}`,
    `L ${rb0.x.toFixed(2)} ${rb0.y.toFixed(2)}`,
    `Q ${rc0.x.toFixed(2)} ${rc0.y.toFixed(2)} ${rt0.x.toFixed(2)} ${rt0.y.toFixed(2)}`,
    `L ${rt1.x.toFixed(2)} ${rt1.y.toFixed(2)}`,
    `Q ${rc1.x.toFixed(2)} ${rc1.y.toFixed(2)} ${rb1.x.toFixed(2)} ${rb1.y.toFixed(2)}`,
    `L ${fr1.x.toFixed(2)} ${fr1.y.toFixed(2)}`,
    `Q ${fc1.x.toFixed(2)} ${fc1.y.toFixed(2)} ${fb1.x.toFixed(2)} ${fb1.y.toFixed(2)}`,
    `L ${lb1.x.toFixed(2)} ${lb1.y.toFixed(2)}`,
    `Q ${lc1.x.toFixed(2)} ${lc1.y.toFixed(2)} ${l1.x.toFixed(2)} ${l1.y.toFixed(2)}`,
    'Z',
  ].join(' ');
}

/** Catmull-Rom 闭合点集转平滑三次贝塞尔 SVG 路径（用于流畅有机曲面鼠标外轮廓） */
function closedSmoothPath(pts: IsoPt[]): string {
  const n = pts.length;
  if (n < 3) return '';
  const at = (i: number) => pts[(i + n) % n]!;
  const segs: string[] = [`M ${at(0).x.toFixed(2)} ${at(0).y.toFixed(2)}`];
  for (let i = 0; i < n; i += 1) {
    const p0 = at(i - 1);
    const p1 = at(i);
    const p2 = at(i + 1);
    const p3 = at(i + 2);
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    segs.push(
      `C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)} ${cp2x.toFixed(2)} ${cp2y.toFixed(2)} ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`,
    );
  }
  segs.push('Z');
  return segs.join(' ');
}

interface FlatIsoKey {
  code: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

function buildIsoKeys(preset: KeyboardLayoutPreset): {
  keys: FlatIsoKey[];
  boardW: number;
  boardH: number;
} {
  const geo = getKeyboardLayout(preset);
  const unit = 220 / geo.totalUnits;
  const rowPitch = Math.min(unit * 1.06, 15.2);
  const gap = Math.max(1.5, unit * 0.14);
  const padX = 9;
  const padY = 9;

  const keys: FlatIsoKey[] = [];
  geo.rows.forEach((row, rIdx) => {
    let curU = 0;
    const y = padY + rIdx * rowPitch;
    for (const slot of row) {
      if (slot.kind === 'spacer') {
        curU += slot.u;
        continue;
      }
      const k = slot as TklKeySpec;
      const x = padX + curU * unit;
      const w = k.u * unit - gap;
      const h = rowPitch - gap;
      keys.push({
        code: k.code,
        label: k.label,
        x,
        y,
        w: Math.max(4, w),
        h: Math.max(4, h),
      });
      curU += k.u;
    }
  });

  const boardW = geo.totalUnits * unit + padX * 2 - gap;
  const boardH = geo.rows.length * rowPitch + padY * 2 - gap;
  return { keys, boardW, boardH };
}

/** 悬浮在等轴测键盘右上方的极简 macOS 线框预览窗 */
function FloatingActionHud({
  scene,
  baseX,
  baseY,
  baseZ,
}: {
  scene: IsometricSceneKind;
  baseX: number;
  baseY: number;
  baseZ: number;
}) {
  const w = 104;
  const h = 62;
  const shadowPath = isoRoundedRectPath(baseX, baseY, w, h, baseZ - 6, 8);
  const framePath = isoRoundedRectPath(baseX, baseY, w, h, baseZ, 8);
  const divL = projIso(baseX + 4, baseY + 12, baseZ);
  const divR = projIso(baseX + w - 4, baseY + 12, baseZ);
  const dots = [10, 16.5, 23].map((dx) => projIso(baseX + dx, baseY + 6.5, baseZ));

  const renderSceneContent = () => {
    if (scene === 'capture' || scene === 'instant' || scene === 'longshot') {
      const sel = isoRoundedRectPath(baseX + 15, baseY + 20, 72, 32, baseZ + 1.5, 4);
      const cursor = projIso(baseX + 82, baseY + 47, baseZ + 2.5);
      return (
        <g className="iso-hud-scene">
          <path d={sel} className="iso-hud-blue-box" />
          {(
            [
              [15, 20],
              [87, 20],
              [87, 52],
              [15, 52],
            ] as const
          ).map(([cx, cy], idx) => {
            const pt = projIso(baseX + cx, baseY + cy, baseZ + 2.5);
            return <circle key={idx} cx={pt.x} cy={pt.y} r="2" className="iso-hud-node" />;
          })}
          <path
            d={`M ${cursor.x.toFixed(1)} ${cursor.y.toFixed(1)} l 0 8 l 2.6 -2.2 l 3.1 1 Z`}
            className="iso-hud-cursor iso-anim-cursor"
          />
        </g>
      );
    }

    if (scene === 'ocr') {
      const l1 = isoRoundedRectPath(baseX + 13, baseY + 21, 60, 5.5, baseZ + 1, 2);
      const l2 = isoRoundedRectPath(baseX + 13, baseY + 32, 76, 5.5, baseZ + 1, 2);
      const l3 = isoRoundedRectPath(baseX + 13, baseY + 43, 46, 5.5, baseZ + 1, 2);
      const scanA = projIso(baseX + 11, baseY + 32, baseZ + 2.5);
      const scanB = projIso(baseX + 93, baseY + 32, baseZ + 2.5);
      return (
        <g className="iso-hud-scene">
          <path d={l1} className="iso-hud-bar-muted" />
          <path d={l2} className="iso-hud-bar-blue" />
          <path d={l3} className="iso-hud-bar-muted" />
          <line
            x1={scanA.x}
            y1={scanA.y}
            x2={scanB.x}
            y2={scanB.y}
            className="iso-hud-scanline iso-anim-scan"
          />
        </g>
      );
    }

    if (scene === 'clipboard' || scene === 'notes') {
      const c1 = isoRoundedRectPath(baseX + 10, baseY + 19, 24, 34, baseZ + 1, 4);
      const c2 = isoRoundedRectPath(baseX + 39, baseY + 19, 26, 34, baseZ + 3, 4);
      const c3 = isoRoundedRectPath(baseX + 70, baseY + 19, 24, 34, baseZ + 1, 4);
      return (
        <g className="iso-hud-scene">
          <path d={c1} className="iso-hud-card-muted" />
          <path d={c2} className="iso-hud-blue-box" />
          <path d={c3} className="iso-hud-card-muted" />
        </g>
      );
    }

    // translate / ai / hardware / pin：极简高光文本条 + 游标
    const mainBar = isoRoundedRectPath(baseX + 14, baseY + 23, 72, 7.5, baseZ + 1.5, 3.5);
    const sub1 = isoRoundedRectPath(baseX + 14, baseY + 37, 42, 5, baseZ + 1, 2.5);
    const sub2 = isoRoundedRectPath(baseX + 61, baseY + 37, 25, 5, baseZ + 1, 2.5);
    const cursor = projIso(baseX + 68, baseY + 28, baseZ + 3);
    return (
      <g className="iso-hud-scene">
        <path d={mainBar} className="iso-hud-bar-blue" />
        <path d={sub1} className="iso-hud-bar-muted" />
        <path d={sub2} className="iso-hud-bar-muted" />
        <path
          d={`M ${cursor.x.toFixed(1)} ${cursor.y.toFixed(1)} l 0 7.5 l 2.5 -2 l 3 0.9 Z`}
          className="iso-hud-cursor iso-anim-cursor"
        />
      </g>
    );
  };

  return (
    <g className="iso-floating-hud">
      <path d={shadowPath} className="iso-wire-faint" />
      <path d={framePath} className="iso-hud-frame" />
      <line x1={divL.x} y1={divL.y} x2={divR.x} y2={divR.y} className="iso-wire-faint" />
      {dots.map((pt, i) => (
        <circle key={i} cx={pt.x} cy={pt.y} r="1.35" className="iso-wire-dot" />
      ))}
      {renderSceneContent()}
    </g>
  );
}

/** 有机平滑三次贝塞尔曲线等轴测鼠标（流线型 Apple / HECATE / Logitech 外轮廓，告别方块锯齿） */
function OrganicIsometricMouse({
  cx,
  cy,
  shape,
  finish,
  leftActive,
  rightActive,
}: {
  cx: number;
  cy: number;
  shape: MouseShapePreset;
  finish: HardwareFinish;
  leftActive: boolean;
  rightActive: boolean;
}) {
  const hw = shape === 'compact' ? 19 : shape === 'ergonomic' ? 23.5 : 21;
  const hl = shape === 'compact' ? 32 : shape === 'ergonomic' ? 40 : 38;

  // 12 点对称 / 人体工学水滴曲线控制点（归一化 u ∈ [-1,1], v ∈ [-1(前鼻), +1(后尾)]）
  const profile: [number, number][] =
    shape === 'ergonomic'
      ? [
          [0.0, -1.0],
          [0.58, -0.9],
          [0.92, -0.48],
          [0.95, 0.04],
          [0.98, 0.56],
          [0.64, 0.94],
          [0.0, 1.0],
          [-0.68, 0.92],
          [-1.08, 0.52],
          [-1.04, 0.0],
          [-0.92, -0.48],
          [-0.58, -0.9],
        ]
      : shape === 'compact'
        ? [
            [0.0, -1.0],
            [0.62, -0.88],
            [0.95, -0.42],
            [1.0, 0.05],
            [0.94, 0.54],
            [0.62, 0.9],
            [0.0, 1.0],
            [-0.62, 0.9],
            [-0.94, 0.54],
            [-1.0, 0.05],
            [-0.95, -0.42],
            [-0.62, -0.88],
          ]
        : [
            // 标准轻量化微收腰对称模具（HECATE G5M Pro / GPW Superlight）
            [0.0, -1.0],
            [0.62, -0.9],
            [0.96, -0.46],
            [0.88, -0.02],
            [0.98, 0.52],
            [0.66, 0.93],
            [0.0, 1.0],
            [-0.66, 0.93],
            [-0.98, 0.52],
            [-0.88, -0.02],
            [-0.96, -0.46],
            [-0.62, -0.9],
          ];

  const shadowPts = profile.map(([u, v]) => projIso(cx + u * hw * 1.05, cy + v * hl * 1.04, -2.5));
  const basePts = profile.map(([u, v]) => projIso(cx + u * hw, cy + v * hl, 0));
  const skirtPts = profile.map(([u, v]) => projIso(cx + u * hw * 0.99, cy + v * hl * 0.99, 3.6));
  const shellPts = profile.map(([u, v]) => {
    const domeZ = 8.2 + 7.2 * Math.cos(u * Math.PI * 0.45) * Math.cos((v - 0.1) * Math.PI * 0.42);
    return projIso(cx + u * hw * 0.92, cy + v * hl * 0.93, domeZ);
  });

  // 左右微动翼板前部点击区
  const leftWing = closedSmoothPath([
    projIso(cx - hw * 0.12, cy - hl * 0.88, 10.5),
    projIso(cx - hw * 0.12, cy - hl * 0.14, 14.5),
    projIso(cx - hw * 0.82, cy - hl * 0.14, 11.2),
    projIso(cx - hw * 0.84, cy - hl * 0.52, 9.8),
    projIso(cx - hw * 0.54, cy - hl * 0.84, 9.5),
  ]);
  const rightWing = closedSmoothPath([
    projIso(cx + hw * 0.12, cy - hl * 0.88, 10.5),
    projIso(cx + hw * 0.54, cy - hl * 0.84, 9.5),
    projIso(cx + hw * 0.84, cy - hl * 0.52, 9.8),
    projIso(cx + hw * 0.82, cy - hl * 0.14, 11.2),
    projIso(cx + hw * 0.12, cy - hl * 0.14, 14.5),
  ]);

  const splitL = projIso(cx - hw * 0.88, cy - hl * 0.11, 10.5);
  const splitM = projIso(cx, cy - hl * 0.08, 15.2);
  const splitR = projIso(cx + hw * 0.88, cy - hl * 0.11, 10.5);
  const wheelWell = isoRoundedRectPath(cx - 3.6, cy - hl * 0.69, 7.2, 16, 13.8, 3.2);
  const wheelPath = isoRoundedRectPath(cx - 2.3, cy - hl * 0.64, 4.6, 12.5, 14.8, 2.2);
  const led = projIso(cx, cy - hl * 0.01, 15.6);

  return (
    <g className="iso-mouse-group" data-finish={finish}>
      <path d={closedSmoothPath(shadowPts)} className="iso-ground-shadow" />
      <path d={closedSmoothPath(basePts)} className="iso-chassis-skirt" />
      <path d={closedSmoothPath(skirtPts)} className="iso-chassis-skirt" />
      <path d={closedSmoothPath(shellPts)} className="iso-chassis-top" />
      <path
        d={`M ${splitL.x.toFixed(1)} ${splitL.y.toFixed(1)} Q ${splitM.x.toFixed(1)} ${splitM.y.toFixed(1)} ${splitR.x.toFixed(1)} ${splitR.y.toFixed(1)}`}
        className="iso-wire-faint"
      />
      <path d={leftWing} className="iso-mouse-paddle" data-active={leftActive} />
      <path d={rightWing} className="iso-mouse-paddle" data-active={rightActive} />
      <path d={wheelWell} className="iso-chassis-skirt" />
      <path d={wheelPath} className="iso-mouse-wheel" />
      <circle cx={led.x} cy={led.y} r="1.9" className="iso-hud-node iso-anim-pulse-node" />
    </g>
  );
}

/** 模式 2：1:1 复刻参考图 2 的 3D 三层悬浮拆解架构（自动精算居中 viewBox，浅色瓷白 / 深色石墨双态优雅） */
function ExplodedThreeLayerSvg({
  glowId,
  activeLabels,
  spread,
  keyboardName,
  mouseName,
  mouseDpi,
}: {
  glowId: string;
  activeLabels: string[];
  spread: boolean;
  keyboardName?: string;
  mouseName?: string;
  mouseDpi: number;
}) {
  const { t } = useTranslation();
  const pw = 148;
  const ph = 78;
  const px = -pw / 2;
  const py = -ph / 2;

  const dzMid = spread ? 46 : 30;
  const dzTop = spread ? 92 : 60;

  const corners: [number, number][] = [
    [px + 12, py + 12],
    [px + pw - 12, py + 12],
    [px + pw - 12, py + ph - 12],
    [px + 12, py + ph - 12],
  ];

  const capLabels = [activeLabels[0] ?? 'Ctrl', activeLabels[1] ?? 'Alt', activeLabels[2] ?? 'V'];

  const botShadow = isoRoundedRectPath(px, py, pw, ph, -10, 12);
  const botBase = isoRoundedRectPath(px, py, pw, ph, -5, 12);
  const botMain = isoRoundedRectPath(px, py, pw, ph, 0, 12);
  const botInner = isoRoundedRectPath(px + 8, py + 8, pw - 16, ph - 16, 0.5, 7);
  const sensorOuter = isoRoundedRectPath(-24, -18, 48, 36, 1.5, 5);
  const sensorInner = isoRoundedRectPath(-13, -10, 26, 20, 2.5, 3);

  const midBase = isoRoundedRectPath(px, py, pw, ph, -5, 12);
  const midMain = isoRoundedRectPath(px, py, pw, ph, 0, 12);

  const topBase = isoRoundedRectPath(px, py, pw, ph, -5, 12);
  const topMain = isoRoundedRectPath(px, py, pw, ph, 0, 12);
  const topLine1 = isoRoundedRectPath(px + 16, py + 18, 48, 5, 1, 2.5);
  const topBlue1 = isoRoundedRectPath(px + 72, py + 18, 54, 5.5, 1.5, 2.8);
  const topLine2 = isoRoundedRectPath(px + 16, py + 34, 88, 5, 1, 2.5);
  const topLine3 = isoRoundedRectPath(px + 16, py + 50, 32, 5, 1, 2.5);
  const topBlue2 = isoRoundedRectPath(px + 56, py + 50, 62, 6, 1.5, 3);

  const tagPt = projIso(px + pw + 14, py + ph * 0.48, 0);

  return (
    <svg
      className="iso-svg iso-svg--exploded"
      viewBox="-140 -146 390 226"
      role="img"
      aria-label={t('settings.inputStats.modeExplodedSvg')}
    >
      <defs>
        <filter id={glowId} x="-30%" y="-30%" width="160%" height="160%">
          <feGaussianBlur stdDeviation="3" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      {/* 垂直虚线能量导轨 */}
      <g className="iso-conduits">
        {corners.map(([cx, cy], idx) => {
          const p0 = projIso(cx, cy, 2);
          const p1 = projIso(cx, cy, dzTop - 2);
          return (
            <line
              key={idx}
              x1={p0.x}
              y1={p0.y}
              x2={p1.x}
              y2={p1.y}
              className="iso-beam iso-beam--vertical"
            />
          );
        })}
      </g>

      {/* 第 1 层（底层）：硬件与光学传感基板 */}
      <g className="iso-layer iso-layer--bot">
        <path d={botShadow} className="iso-ground-shadow" />
        <path d={botBase} className="iso-chassis-base" />
        <path d={botMain} className="iso-layer-plane" />
        <path d={botInner} className="iso-wire-faint" />
        <path d={sensorOuter} className="iso-sensor-die" />
        <path d={sensorInner} className="iso-sensor-core" />
        {[-44, -22, 0, 22, 44].map((tx, i) => {
          const a = projIso(tx, py + ph - 5, 0.5);
          const b = projIso(tx, py + ph - 1, 0.5);
          return <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} className="iso-wire-tick" />;
        })}
        <text x={tagPt.x} y={tagPt.y} className="iso-callout">
          {t('settings.inputStats.layerSensor')} · {`${mouseDpi}\u00A0DPI`}
        </text>
        {mouseName && (
          <text x={tagPt.x} y={tagPt.y + 12} className="iso-callout-sub">
            {mouseName}
          </text>
        )}
      </g>

      {/* 第 2 层（中层）：3D 悬浮电光蓝键帽矩阵 */}
      <g
        className="iso-layer iso-layer--mid"
        style={{ '--layer-y': `${-dzMid}px` } as React.CSSProperties}
      >
        <path d={midBase} className="iso-chassis-base" />
        <path d={midMain} className="iso-layer-plane" />
        {[-44, -12, 20].map((kx, idx) => {
          const kw = 26;
          const kh = 24;
          const ky = -12;
          const base = isoRoundedRectPath(kx, ky, kw, kh, 1, 5);
          const skirt = isoExtrudeSkirtPath(kx, ky, kw, kh, 1, 9.5);
          const top = isoRoundedRectPath(kx + 1.5, ky + 1.5, kw - 3, kh - 3, 10, 4);
          const center = projIso(kx + kw / 2, ky + kh / 2, 10.2);
          return (
            <g
              key={idx}
              className="iso-hero-cap"
              style={{ '--cap-i': idx } as React.CSSProperties}
              filter={`url(#${glowId})`}
            >
              <path d={base} className="iso-key-base-active" />
              <path d={skirt} className="iso-key-skirt-active" />
              <path d={top} className="iso-key-top-active" />
              <text x={center.x} y={center.y + 0.5} className="iso-key-legend-hero">
                {capLabels[idx]}
              </text>
            </g>
          );
        })}
        <text x={tagPt.x} y={tagPt.y} className="iso-callout">
          {t('settings.inputStats.layerKeys')}
        </text>
        {keyboardName && (
          <text x={tagPt.x} y={tagPt.y + 12} className="iso-callout-sub">
            {keyboardName}
          </text>
        )}
      </g>

      {/* 第 3 层（顶层）：ClipFlow 实时输出层 */}
      <g
        className="iso-layer iso-layer--top"
        style={{ '--layer-y': `${-dzTop}px` } as React.CSSProperties}
      >
        <path d={topBase} className="iso-chassis-base" />
        <path d={topMain} className="iso-layer-plane iso-layer-plane--top" />
        <path d={topLine1} className="iso-hud-bar-muted" />
        <path d={topBlue1} className="iso-hud-bar-blue" />
        <path d={topLine2} className="iso-hud-bar-muted" />
        <path d={topLine3} className="iso-hud-bar-muted" />
        <path d={topBlue2} className="iso-hud-bar-blue" />
        <text x={tagPt.x} y={tagPt.y} className="iso-callout">
          {t('settings.inputStats.layerHud')}
        </text>
      </g>
    </svg>
  );
}

export const IsometricHardwareSvg = memo(function IsometricHardwareSvg({
  mode,
  layoutPreset = 'tkl87',
  keyboardFinish = 'silver',
  mouseFinish = 'obsidian',
  highlightKeys = [],
  listening = false,
  previewScene = 'hardware',
  showMouse = false,
  mouseShape = 'symmetrical',
  mouseDpi = 800,
  mouseName,
  keyboardName,
  explodedSpread = true,
  interactiveTilt = true,
  pulseKeys,
  onKeyClick,
}: IsometricHardwareSvgProps) {
  const glowId = useId().replace(/:/g, '');
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [livePressed, setLivePressed] = useState<Set<string>>(() => new Set());
  const [mouseBtns, setMouseBtns] = useState<{ l: boolean; r: boolean }>({ l: false, r: false });
  const [tilt, setTilt] = useState<{ rx: number; ry: number }>({ rx: 0, ry: 0 });

  useEffect(() => {
    const isEditable = (target: EventTarget | null) =>
      target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    const onDown = (e: KeyboardEvent) => {
      if (isEditable(e.target)) return;
      setLivePressed((prev) => {
        if (prev.has(e.code)) return prev;
        const next = new Set(prev);
        next.add(e.code);
        return next;
      });
    };
    const onUp = (e: KeyboardEvent) => {
      setLivePressed((prev) => {
        if (!prev.has(e.code)) return prev;
        const next = new Set(prev);
        next.delete(e.code);
        return next;
      });
    };
    const onBlur = () => setLivePressed(new Set());
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  const activeSet = useMemo(() => {
    const s = new Set<string>(highlightKeys);
    for (const c of livePressed) s.add(c);
    if (pulseKeys) {
      for (const c of pulseKeys) s.add(c);
    }
    return s;
  }, [highlightKeys, livePressed, pulseKeys]);

  const { keys, boardW, boardH } = useMemo(() => buildIsoKeys(layoutPreset), [layoutPreset]);

  const hudX = boardW * 0.44;
  const hudY = -92;
  const hudZ = 22;
  const mouseCx = boardW + 42;
  const mouseCy = boardH * 0.5;

  // 数学精确计算所有投影边界点，保证任意配列下完美居中、四周呼吸留白充裕、永不裁切
  const viewBox = useMemo(() => {
    const pts: IsoPt[] = [
      projIso(0, 0, 0),
      projIso(boardW, 0, 0),
      projIso(boardW, boardH, 0),
      projIso(0, boardH, 0),
      projIso(0, 0, 14),
      projIso(boardW, 0, 14),
      projIso(hudX, hudY, hudZ + 6),
      projIso(hudX + 104, hudY, hudZ + 6),
      projIso(hudX + 104, hudY + 62, hudZ - 6),
      projIso(hudX, hudY + 62, hudZ - 6),
    ];
    if (showMouse) {
      pts.push(
        projIso(mouseCx - 25, mouseCy - 42, 0),
        projIso(mouseCx + 25, mouseCy + 42, 0),
        projIso(mouseCx + 25, mouseCy - 42, 16),
      );
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const pt of pts) {
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }
    const padX = 28;
    const padY = 18;
    return `${(minX - padX).toFixed(1)} ${(minY - padY).toFixed(1)} ${(maxX - minX + padX * 2).toFixed(1)} ${(maxY - minY + padY * 2).toFixed(1)}`;
  }, [boardW, boardH, hudX, hudY, hudZ, showMouse, mouseCx, mouseCy]);

  const chassisShadow = useMemo(
    () => isoRoundedRectPath(0, 0, boardW, boardH, -2.5, 11),
    [boardW, boardH],
  );
  const chassisBase = useMemo(
    () => isoRoundedRectPath(0, 0, boardW, boardH, 0, 11),
    [boardW, boardH],
  );
  const chassisSkirt = useMemo(
    () => isoExtrudeSkirtPath(0, 0, boardW, boardH, 0, 7.2, 11),
    [boardW, boardH],
  );
  const chassisTop = useMemo(
    () => isoRoundedRectPath(0, 0, boardW, boardH, 7.2, 11),
    [boardW, boardH],
  );

  const beamPairs = useMemo(() => {
    const activeList = keys.filter((k) => activeSet.has(k.code));
    const anchorA = activeList[0] ?? keys[Math.floor(keys.length * 0.35)];
    const anchorB = activeList[activeList.length - 1] ?? keys[Math.floor(keys.length * 0.72)];
    if (!anchorA || !anchorB) return [];
    const ptA = projIso(anchorA.x + anchorA.w * 0.5, anchorA.y + anchorA.h * 0.5, 12.2);
    const ptB = projIso(anchorB.x + anchorB.w * 0.5, anchorB.y + anchorB.h * 0.5, 12.2);
    // 按屏幕纵向位置排序，确保上方键帽连到预览窗左前角、下方键帽连到右前角，避免两条虚线交叉缠绕
    const [topStart, botStart] = ptA.y <= ptB.y ? [ptA, ptB] : [ptB, ptA];
    const e1 = projIso(hudX + 18, hudY + 62, hudZ);
    const e2 = projIso(hudX + 82, hudY + 62, hudZ);
    const makeArc = (s: IsoPt, e: IsoPt, lift: number) => {
      const cx = (s.x + e.x) * 0.5;
      const cy = (s.y + e.y) * 0.5 - lift;
      return {
        s,
        e,
        d: `M ${s.x.toFixed(2)} ${s.y.toFixed(2)} Q ${cx.toFixed(2)} ${cy.toFixed(2)} ${e.x.toFixed(2)} ${e.y.toFixed(2)}`,
      };
    };
    return [makeArc(topStart, e1, 9), makeArc(botStart, e2, 6)];
  }, [keys, activeSet, hudX, hudY, hudZ]);

  const activeLabels = useMemo(() => {
    const list: string[] = [];
    for (const k of keys) {
      if (activeSet.has(k.code)) {
        list.push(k.label);
        if (list.length >= 3) break;
      }
    }
    return list;
  }, [keys, activeSet]);

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!interactiveTilt || !wrapRef.current) return;
      const rect = wrapRef.current.getBoundingClientRect();
      const nx = ((e.clientX - rect.left) / Math.max(1, rect.width) - 0.5) * 2;
      const ny = ((e.clientY - rect.top) / Math.max(1, rect.height) - 0.5) * 2;
      setTilt({ rx: -ny * 3.2, ry: nx * 4.2 });
    },
    [interactiveTilt],
  );

  const onPointerLeave = useCallback(() => {
    setTilt({ rx: 0, ry: 0 });
    setMouseBtns({ l: false, r: false });
  }, []);

  return (
    <div
      ref={wrapRef}
      className="iso-stage"
      data-listening={listening}
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
      onPointerDown={(e) => {
        if (!showMouse) return;
        if (e.button === 0) setMouseBtns((s) => ({ ...s, l: true }));
        if (e.button === 2) setMouseBtns((s) => ({ ...s, r: true }));
      }}
      onPointerUp={() => setMouseBtns({ l: false, r: false })}
      onContextMenu={(e) => {
        if (showMouse) e.preventDefault();
      }}
    >
      <div
        className="iso-stage__inner"
        style={
          {
            '--iso-rx': `${tilt.rx.toFixed(2)}deg`,
            '--iso-ry': `${tilt.ry.toFixed(2)}deg`,
          } as React.CSSProperties
        }
      >
        {mode === 'exploded' ? (
          <ExplodedThreeLayerSvg
            glowId={glowId}
            activeLabels={activeLabels}
            spread={explodedSpread}
            keyboardName={keyboardName}
            mouseName={mouseName}
            mouseDpi={mouseDpi}
          />
        ) : (
          <svg
            className="iso-svg"
            viewBox={viewBox}
            role="img"
            aria-label="3D isometric wireframe keyboard"
          >
            <defs>
              <filter id={glowId} x="-35%" y="-35%" width="170%" height="170%">
                <feGaussianBlur stdDeviation="2.6" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
            </defs>

            <FloatingActionHud
              scene={previewScene}
              baseX={hudX}
              baseY={hudY}
              baseZ={hudZ}
            />

            {/* 键盘机身与 3D 键帽（材质作用域独立，不影响上方悬浮窗与鼠标配色） */}
            <g className="iso-kb-group" data-finish={keyboardFinish}>
              <g className="iso-chassis">
                <path d={chassisShadow} className="iso-ground-shadow" />
                <path d={chassisBase} className="iso-chassis-base" />
                <path d={chassisSkirt} className="iso-chassis-skirt" />
                <path d={chassisTop} className="iso-chassis-top" />
              </g>

              {/* 雕塑感 3D 键帽矩阵 */}
              <g className="iso-keys">
                {keys.map((k) => {
                  const isActive = activeSet.has(k.code);
                  const isPressed = livePressed.has(k.code);
                  const base = isoRoundedRectPath(k.x, k.y, k.w, k.h, 7.4, 2.5);
                  const skirt = isoExtrudeSkirtPath(k.x, k.y, k.w, k.h, 7.4, 11.4);
                  const top = isoRoundedRectPath(
                    k.x + 0.65,
                    k.y + 0.65,
                    k.w - 1.3,
                    k.h - 1.3,
                    11.6,
                    2.1,
                  );
                  const center = projIso(k.x + k.w * 0.5, k.y + k.h * 0.5, 11.8);
                  return (
                    <g
                      key={k.code}
                      className="iso-key"
                      data-active={isActive}
                      data-pressed={isPressed}
                      filter={isActive ? `url(#${glowId})` : undefined}
                      onClick={onKeyClick ? () => onKeyClick(k.code) : undefined}
                      style={onKeyClick ? { cursor: 'pointer' } : undefined}
                    >
                      <path
                        d={base}
                        className={isActive ? 'iso-key-base-active' : 'iso-key-base'}
                      />
                      <path
                        d={skirt}
                        className={isActive ? 'iso-key-skirt-active' : 'iso-key-skirt'}
                      />
                      <path
                        d={top}
                        className={isActive ? 'iso-key-top-active' : 'iso-key-top'}
                      />
                      {isActive && (
                        <text x={center.x} y={center.y + 0.4} className="iso-key-legend">
                          {k.label}
                        </text>
                      )}
                    </g>
                  );
                })}
              </g>
            </g>

            {showMouse && (
              <OrganicIsometricMouse
                cx={mouseCx}
                cy={mouseCy}
                shape={mouseShape}
                finish={mouseFinish}
                leftActive={mouseBtns.l}
                rightActive={mouseBtns.r}
              />
            )}

            {/* 悬浮连接虚线置于键帽与鼠标最顶层，从高亮键帽表面弧形跃起直达预览窗前缘，绝不被机身遮挡 */}
            <g className="iso-beams" aria-hidden="true">
              {beamPairs.map((b, i) => (
                <g key={i}>
                  <path d={b.d} className="iso-beam-halo" />
                  <path
                    d={b.d}
                    className="iso-beam"
                    data-hot={activeSet.size > 0 || listening}
                  />
                  <circle
                    cx={b.s.x}
                    cy={b.s.y}
                    r="1.75"
                    className="iso-beam-dot"
                    data-hot={activeSet.size > 0 || listening}
                  />
                  <circle
                    cx={b.e.x}
                    cy={b.e.y}
                    r="1.75"
                    className="iso-beam-dot"
                    data-hot={activeSet.size > 0 || listening}
                  />
                </g>
              ))}
            </g>
          </svg>
        )}
      </div>
    </div>
  );
});
