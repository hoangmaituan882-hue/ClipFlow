// 87 键 ANSI TKL（无小键盘）精准物理键位布局引擎 + 热度映射与物理单位换算。
// 每行严格等于 18.5u（主键盘区 15.0u + 间距 0.5u + 功能/方向区 3.0u），
// 映射到 CSS Grid 74 列（1u = 4 列），任意窗口尺寸下亚像素对齐零漂移。

import type { KeyboardLayoutPreset } from '@/lib/types';

export type KeyCategory = 'alpha' | 'control' | 'modifier' | 'nav' | 'function';

export interface TklKeySpec {
  kind: 'key';
  code: string;
  label: string;
  subLabel?: string;
  /** 键帽宽度（标准 1u 单位，必须为 0.25 的整数倍） */
  u: number;
  category: KeyCategory;
  /** 可选：用于左侧/右侧紧凑文字对齐 */
  compact?: boolean;
}

export interface TklSpacerSpec {
  kind: 'spacer';
  u: number;
}

export type TklSlot = TklKeySpec | TklSpacerSpec;

const k = (
  code: string,
  label: string,
  category: KeyCategory,
  u = 1,
  extra?: { subLabel?: string; compact?: boolean },
): TklKeySpec => ({
  kind: 'key',
  code,
  label,
  category,
  u,
  ...extra,
});

const sp = (u: number): TklSpacerSpec => ({ kind: 'spacer', u });

export const TKL_TOTAL_UNITS = 18.5;
export const TKL_GRID_COLUMNS = 74; // 18.5 * 4

export const TKL_ROWS: TklSlot[][] = [
  // Row 0: Esc + F1..F12 + PrtSc / ScrLk / Pause (15.0u + 0.5u + 3.0u = 18.5u)
  [
    k('Escape', 'Esc', 'function', 1, { compact: true }),
    sp(1),
    k('F1', 'F1', 'function'),
    k('F2', 'F2', 'function'),
    k('F3', 'F3', 'function'),
    k('F4', 'F4', 'function'),
    sp(0.5),
    k('F5', 'F5', 'function'),
    k('F6', 'F6', 'function'),
    k('F7', 'F7', 'function'),
    k('F8', 'F8', 'function'),
    sp(0.5),
    k('F9', 'F9', 'function'),
    k('F10', 'F10', 'function'),
    k('F11', 'F11', 'function'),
    k('F12', 'F12', 'function'),
    sp(0.5),
    k('PrintScreen', 'Prt', 'function', 1, { compact: true }),
    k('ScrollLock', 'Scr', 'function', 1, { compact: true }),
    k('Pause', 'Pau', 'function', 1, { compact: true }),
  ],
  // Row 1: Number row + Ins / Home / PgUp
  [
    k('Backquote', '`', 'alpha', 1, { subLabel: '~' }),
    k('Digit1', '1', 'alpha', 1, { subLabel: '!' }),
    k('Digit2', '2', 'alpha', 1, { subLabel: '@' }),
    k('Digit3', '3', 'alpha', 1, { subLabel: '#' }),
    k('Digit4', '4', 'alpha', 1, { subLabel: '$' }),
    k('Digit5', '5', 'alpha', 1, { subLabel: '%' }),
    k('Digit6', '6', 'alpha', 1, { subLabel: '^' }),
    k('Digit7', '7', 'alpha', 1, { subLabel: '&' }),
    k('Digit8', '8', 'alpha', 1, { subLabel: '*' }),
    k('Digit9', '9', 'alpha', 1, { subLabel: '(' }),
    k('Digit0', '0', 'alpha', 1, { subLabel: ')' }),
    k('Minus', '-', 'alpha', 1, { subLabel: '_' }),
    k('Equal', '=', 'alpha', 1, { subLabel: '+' }),
    k('Backspace', '⌫', 'control', 2),
    sp(0.5),
    k('Insert', 'Ins', 'nav', 1, { compact: true }),
    k('Home', 'Hom', 'nav', 1, { compact: true }),
    k('PageUp', 'PgU', 'nav', 1, { compact: true }),
  ],
  // Row 2: QWERTY + Del / End / PgDn
  [
    k('Tab', 'Tab', 'control', 1.5, { compact: true }),
    k('KeyQ', 'Q', 'alpha'),
    k('KeyW', 'W', 'alpha'),
    k('KeyE', 'E', 'alpha'),
    k('KeyR', 'R', 'alpha'),
    k('KeyT', 'T', 'alpha'),
    k('KeyY', 'Y', 'alpha'),
    k('KeyU', 'U', 'alpha'),
    k('KeyI', 'I', 'alpha'),
    k('KeyO', 'O', 'alpha'),
    k('KeyP', 'P', 'alpha'),
    k('BracketLeft', '[', 'alpha'),
    k('BracketRight', ']', 'alpha'),
    k('Backslash', '\\', 'alpha', 1.5),
    sp(0.5),
    k('Delete', 'Del', 'nav', 1, { compact: true }),
    k('End', 'End', 'nav', 1, { compact: true }),
    k('PageDown', 'PgD', 'nav', 1, { compact: true }),
  ],
  // Row 3: Home row
  [
    k('CapsLock', 'Caps', 'control', 1.75, { compact: true }),
    k('KeyA', 'A', 'alpha'),
    k('KeyS', 'S', 'alpha'),
    k('KeyD', 'D', 'alpha'),
    k('KeyF', 'F', 'alpha'),
    k('KeyG', 'G', 'alpha'),
    k('KeyH', 'H', 'alpha'),
    k('KeyJ', 'J', 'alpha'),
    k('KeyK', 'K', 'alpha'),
    k('KeyL', 'L', 'alpha'),
    k('Semicolon', ';', 'alpha'),
    k('Quote', "'", 'alpha'),
    k('Enter', '↵', 'control', 2.25),
    sp(3.5),
  ],
  // Row 4: Shift row + ArrowUp
  [
    k('ShiftLeft', '⇧', 'modifier', 2.25),
    k('KeyZ', 'Z', 'alpha'),
    k('KeyX', 'X', 'alpha'),
    k('KeyC', 'C', 'alpha'),
    k('KeyV', 'V', 'alpha'),
    k('KeyB', 'B', 'alpha'),
    k('KeyN', 'N', 'alpha'),
    k('KeyM', 'M', 'alpha'),
    k('Comma', ',', 'alpha'),
    k('Period', '.', 'alpha'),
    k('Slash', '/', 'alpha'),
    k('ShiftRight', '⇧', 'modifier', 2.75),
    sp(1.5),
    k('ArrowUp', '↑', 'nav'),
    sp(1),
  ],
  // Row 5: Bottom modifiers + Space + Arrows
  [
    k('ControlLeft', 'Ctrl', 'modifier', 1.25, { compact: true }),
    k('MetaLeft', 'Win', 'modifier', 1.25, { compact: true }),
    k('AltLeft', 'Alt', 'modifier', 1.25, { compact: true }),
    k('Space', 'space', 'control', 6.25, { compact: true }),
    k('AltRight', 'Alt', 'modifier', 1.25, { compact: true }),
    k('MetaRight', 'Win', 'modifier', 1.25, { compact: true }),
    k('ContextMenu', 'Menu', 'modifier', 1.25, { compact: true }),
    k('ControlRight', 'Ctrl', 'modifier', 1.25, { compact: true }),
    sp(0.5),
    k('ArrowLeft', '←', 'nav'),
    k('ArrowDown', '↓', 'nav'),
    k('ArrowRight', '→', 'nav'),
  ],
];

const KEY_LOOKUP = new Map<string, TklKeySpec>();
for (const row of TKL_ROWS) {
  for (const slot of row) {
    if (slot.kind === 'key') {
      KEY_LOOKUP.set(slot.code, slot);
    }
  }
}

export function getKeySpec(code: string): TklKeySpec | undefined {
  return KEY_LOOKUP.get(code);
}

export interface KeyboardLayoutGeometry {
  preset: KeyboardLayoutPreset;
  totalUnits: number;
  gridColumns: number;
  rows: TklSlot[][];
  keyCount: number;
}

const COMPACT_75_ROWS: TklSlot[][] = [
  // 16.0u: Esc + F1..F12 + Del + Home + End
  [
    k('Escape', 'Esc', 'function', 1, { compact: true }),
    k('F1', 'F1', 'function'),
    k('F2', 'F2', 'function'),
    k('F3', 'F3', 'function'),
    k('F4', 'F4', 'function'),
    k('F5', 'F5', 'function'),
    k('F6', 'F6', 'function'),
    k('F7', 'F7', 'function'),
    k('F8', 'F8', 'function'),
    k('F9', 'F9', 'function'),
    k('F10', 'F10', 'function'),
    k('F11', 'F11', 'function'),
    k('F12', 'F12', 'function'),
    k('Delete', 'Del', 'nav', 1, { compact: true }),
    k('Home', 'Hom', 'nav', 1, { compact: true }),
    k('End', 'End', 'nav', 1, { compact: true }),
  ],
  // 16.0u: Number row + PgUp
  [
    k('Backquote', '`', 'alpha', 1, { subLabel: '~' }),
    k('Digit1', '1', 'alpha', 1, { subLabel: '!' }),
    k('Digit2', '2', 'alpha', 1, { subLabel: '@' }),
    k('Digit3', '3', 'alpha', 1, { subLabel: '#' }),
    k('Digit4', '4', 'alpha', 1, { subLabel: '$' }),
    k('Digit5', '5', 'alpha', 1, { subLabel: '%' }),
    k('Digit6', '6', 'alpha', 1, { subLabel: '^' }),
    k('Digit7', '7', 'alpha', 1, { subLabel: '&' }),
    k('Digit8', '8', 'alpha', 1, { subLabel: '*' }),
    k('Digit9', '9', 'alpha', 1, { subLabel: '(' }),
    k('Digit0', '0', 'alpha', 1, { subLabel: ')' }),
    k('Minus', '-', 'alpha', 1, { subLabel: '_' }),
    k('Equal', '=', 'alpha', 1, { subLabel: '+' }),
    k('Backspace', '⌫', 'control', 2),
    k('PageUp', 'PgU', 'nav', 1, { compact: true }),
  ],
  // 16.0u: QWERTY + PgDn
  [
    k('Tab', 'Tab', 'control', 1.5, { compact: true }),
    k('KeyQ', 'Q', 'alpha'),
    k('KeyW', 'W', 'alpha'),
    k('KeyE', 'E', 'alpha'),
    k('KeyR', 'R', 'alpha'),
    k('KeyT', 'T', 'alpha'),
    k('KeyY', 'Y', 'alpha'),
    k('KeyU', 'U', 'alpha'),
    k('KeyI', 'I', 'alpha'),
    k('KeyO', 'O', 'alpha'),
    k('KeyP', 'P', 'alpha'),
    k('BracketLeft', '[', 'alpha'),
    k('BracketRight', ']', 'alpha'),
    k('Backslash', '\\', 'alpha', 1.5),
    k('PageDown', 'PgD', 'nav', 1, { compact: true }),
  ],
  // 16.0u: ASDF + Ins
  [
    k('CapsLock', 'Caps', 'modifier', 1.75, { compact: true }),
    k('KeyA', 'A', 'alpha'),
    k('KeyS', 'S', 'alpha'),
    k('KeyD', 'D', 'alpha'),
    k('KeyF', 'F', 'alpha'),
    k('KeyG', 'G', 'alpha'),
    k('KeyH', 'H', 'alpha'),
    k('KeyJ', 'J', 'alpha'),
    k('KeyK', 'K', 'alpha'),
    k('KeyL', 'L', 'alpha'),
    k('Semicolon', ';', 'alpha'),
    k('Quote', "'", 'alpha'),
    k('Enter', '↵', 'control', 2.25),
    k('Insert', 'Ins', 'nav', 1, { compact: true }),
  ],
  // 16.0u: ZXCV + RShift(1.75) + Up + Prt
  [
    k('ShiftLeft', '⇧', 'modifier', 2.25),
    k('KeyZ', 'Z', 'alpha'),
    k('KeyX', 'X', 'alpha'),
    k('KeyC', 'C', 'alpha'),
    k('KeyV', 'V', 'alpha'),
    k('KeyB', 'B', 'alpha'),
    k('KeyN', 'N', 'alpha'),
    k('KeyM', 'M', 'alpha'),
    k('Comma', ',', 'alpha'),
    k('Period', '.', 'alpha'),
    k('Slash', '/', 'alpha'),
    k('ShiftRight', '⇧', 'modifier', 1.75),
    k('ArrowUp', '↑', 'nav'),
    k('PrintScreen', 'Prt', 'function', 1, { compact: true }),
  ],
  // 16.0u: Bottom row + tucked arrows
  [
    k('ControlLeft', 'Ctrl', 'modifier', 1.25, { compact: true }),
    k('MetaLeft', 'Win', 'modifier', 1.25, { compact: true }),
    k('AltLeft', 'Alt', 'modifier', 1.25, { compact: true }),
    k('Space', 'space', 'control', 6.25, { compact: true }),
    k('AltRight', 'Alt', 'modifier', 1, { compact: true }),
    k('ContextMenu', 'Fn', 'modifier', 1, { compact: true }),
    k('ControlRight', 'Ctrl', 'modifier', 1, { compact: true }),
    k('ArrowLeft', '←', 'nav'),
    k('ArrowDown', '↓', 'nav'),
    k('ArrowRight', '→', 'nav'),
  ],
];

const COMPACT_65_ROWS: TklSlot[][] = [
  [
    k('Escape', 'Esc', 'function', 1, { compact: true }),
    ...(COMPACT_75_ROWS[1] ?? []).slice(1, -1),
    k('Delete', 'Del', 'nav', 1, { compact: true }),
  ],
  COMPACT_75_ROWS[2] ?? [],
  COMPACT_75_ROWS[3] ?? [],
  [...(COMPACT_75_ROWS[4] ?? []).slice(0, -1), k('Home', 'Hom', 'nav', 1, { compact: true })],
  COMPACT_75_ROWS[5] ?? [],
];

const FULL_104_ROWS: TklSlot[][] = [
  [...(TKL_ROWS[0] ?? []), sp(4.5)],
  [
    ...(TKL_ROWS[1] ?? []),
    sp(0.5),
    k('NumLock', 'Num', 'function', 1, { compact: true }),
    k('NumpadDivide', '/', 'alpha'),
    k('NumpadMultiply', '*', 'alpha'),
    k('NumpadSubtract', '-', 'alpha'),
  ],
  [
    ...(TKL_ROWS[2] ?? []),
    sp(0.5),
    k('Numpad7', '7', 'alpha'),
    k('Numpad8', '8', 'alpha'),
    k('Numpad9', '9', 'alpha'),
    k('NumpadAdd', '+', 'alpha'),
  ],
  [
    ...(TKL_ROWS[3] ?? []),
    sp(0.5),
    k('Numpad4', '4', 'alpha'),
    k('Numpad5', '5', 'alpha'),
    k('Numpad6', '6', 'alpha'),
    sp(1),
  ],
  [
    ...(TKL_ROWS[4] ?? []),
    sp(0.5),
    k('Numpad1', '1', 'alpha'),
    k('Numpad2', '2', 'alpha'),
    k('Numpad3', '3', 'alpha'),
    k('NumpadEnter', '↵', 'control'),
  ],
  [
    ...(TKL_ROWS[5] ?? []),
    sp(0.5),
    k('Numpad0', '0', 'alpha', 2),
    k('NumpadDecimal', '.', 'alpha'),
    sp(1),
  ],
];

export function getKeyboardLayout(preset: KeyboardLayoutPreset): KeyboardLayoutGeometry {
  switch (preset) {
    case 'compact75':
      return { preset, totalUnits: 16, gridColumns: 64, rows: COMPACT_75_ROWS, keyCount: 84 };
    case 'compact65':
      return { preset, totalUnits: 16, gridColumns: 64, rows: COMPACT_65_ROWS, keyCount: 68 };
    case 'full104':
      return { preset, totalUnits: 23, gridColumns: 92, rows: FULL_104_ROWS, keyCount: 104 };
    case 'tkl87':
    default:
      return { preset: 'tkl87', totalUnits: TKL_TOTAL_UNITS, gridColumns: TKL_GRID_COLUMNS, rows: TKL_ROWS, keyCount: 87 };
  }
}

/** 获取某个键码的优雅展示名称（用于气泡、Top 键排行和双向筛选标签）。 */
export function keyDisplayName(code: string): string {
  switch (code) {
    case 'Space':
      return 'Space';
    case 'Backspace':
      return 'Backspace';
    case 'Enter':
      return 'Enter';
    case 'ShiftLeft':
      return 'L-Shift';
    case 'ShiftRight':
      return 'R-Shift';
    case 'ControlLeft':
      return 'L-Ctrl';
    case 'ControlRight':
      return 'R-Ctrl';
    case 'AltLeft':
      return 'L-Alt';
    case 'AltRight':
      return 'R-Alt';
    case 'MetaLeft':
      return 'L-Win';
    case 'MetaRight':
      return 'R-Win';
    case 'PrintScreen':
      return 'PrtSc';
    case 'ScrollLock':
      return 'ScrLk';
    case 'PageUp':
      return 'PgUp';
    case 'PageDown':
      return 'PgDn';
    case 'ContextMenu':
      return 'Menu';
    default:
      return KEY_LOOKUP.get(code)?.label ?? code;
  }
}

/** 短标签（用于软件排行卡片内嵌键帽徽章）。 */
export function keyShortBadge(code: string): string {
  switch (code) {
    case 'Space':
      return '␣';
    case 'Backspace':
      return '⌫';
    case 'Enter':
      return '↵';
    case 'ShiftLeft':
    case 'ShiftRight':
      return '⇧';
    case 'ControlLeft':
    case 'ControlRight':
      return 'Ctrl';
    case 'AltLeft':
    case 'AltRight':
      return 'Alt';
    case 'MetaLeft':
    case 'MetaRight':
      return 'Win';
    default:
      return KEY_LOOKUP.get(code)?.label ?? code;
  }
}

export function keyCategoryOf(code: string): KeyCategory {
  return KEY_LOOKUP.get(code)?.category ?? 'alpha';
}

export type HeatScaleMode = 'log' | 'linear';

/**
 * 将单个按键的敲击次数映射为 5 级钴蓝热力阶梯（0..=4，对应参考图 1 的 Fewer [■■■■■] More）。
 * - `log` 模式（默认）：使用 log1p 映射，防止 Space / Backspace 一骑绝尘把字母区压成一片死灰；
 * - `linear` 模式：线性绝对占比，直观呈现绝对高频键。
 */
export function heatLevel(count: number, maxCount: number, mode: HeatScaleMode = 'log'): 0 | 1 | 2 | 3 | 4 {
  if (count <= 0 || maxCount <= 0) return 0;
  const ratio =
    mode === 'log'
      ? Math.log1p(count) / Math.log1p(maxCount)
      : count / maxCount;
  if (ratio >= 0.82) return 4;
  if (ratio >= 0.56) return 3;
  if (ratio >= 0.30) return 2;
  return 1;
}

/** 格式化物理手腕鼠标位移距离（米 / 公里）。 */
export function formatWristDistance(meters: number): { value: string; unit: 'cm' | 'm' | 'km' } {
  if (!Number.isFinite(meters) || meters <= 0) {
    return { value: '0.0', unit: 'm' };
  }
  if (meters < 1) {
    return { value: (meters * 100).toFixed(0), unit: 'cm' };
  }
  if (meters >= 1000) {
    return { value: (meters / 1000).toFixed(2), unit: 'km' };
  }
  if (meters >= 100) {
    return { value: meters.toFixed(0), unit: 'm' };
  }
  return { value: meters.toFixed(1), unit: 'm' };
}

/** 紧凑计数（侧栏与坐标轴用）：12840 -> "12.8k"。 */
export function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

/** 计算周期对比增幅百分比；若上期为 0 返回 null。 */
export function calcDeltaPercent(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  return Math.round(((current - previous) / previous) * 100);
}

/** 将活跃秒数格式化为可读时长（如 "2.4 h" / "38 m" / "<1 m"）。 */
export function formatActiveDuration(secs: number): { value: string; unit: 'h' | 'm' } {
  if (!Number.isFinite(secs) || secs <= 0) return { value: '0', unit: 'm' };
  if (secs >= 3600) {
    return { value: (secs / 3600).toFixed(1), unit: 'h' };
  }
  const mins = Math.max(1, Math.round(secs / 60));
  return { value: String(mins), unit: 'm' };
}

/** 把软件名裁剪成 2 字母徽章缩写（参考图 4 无图标时的降级瓷砖）。 */
export function appMonogram(name: string): string {
  const cleaned = name.replace(/\.exe$/i, '').trim();
  if (!cleaned) return '??';
  const words = cleaned.split(/[\s_-]+/).filter(Boolean);
  const w0 = words[0];
  const w1 = words[1];
  if (w0 && w1 && /^[A-Za-z]/.test(w0) && /^[A-Za-z]/.test(w1)) {
    return `${w0[0] ?? ''}${w1[0] ?? ''}`.toUpperCase();
  }
  return cleaned.slice(0, 2);
}

/** 今天本地日期 `YYYY-MM-DD`。 */
export function todayLocalIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 将日期字符串偏移 N 天并返回 `YYYY-MM-DD`。 */
export function shiftIsoDay(iso: string, deltaDays: number): string {
  const parts = iso.split('-').map(Number);
  const y = parts[0] || new Date().getFullYear();
  const m = parts[1] || 1;
  const d = parts[2] || 1;
  const dt = new Date(y, m - 1, d + deltaDays);
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export interface InputStylePoint {
  /** 0 = 纯鼠标驱动，100 = 纯键盘驱动 */
  x: number;
  /** 0 = 碎片轻点，100 = 高密度深度流 */
  y: number;
  /** 0..100 键盘输入占比 */
  keyboardShare: number;
  /** 平均活跃速率（键/分） */
  kpm: number;
}

/**
 * 计算输入画像二维坐标（呼应参考图 3 右卡二维点阵坐标板）：
 * - X 轴：鼠标权重（左）↔ 键盘权重（右）
 * - Y 轴：碎片轻点（下）↔ 高速深度流（上）
 */
export function computeInputStylePoint(input: {
  keystrokes: number;
  mouseMeters: number;
  clicks: number;
  activeSecs: number;
}): InputStylePoint {
  const keys = Math.max(0, input.keystrokes);
  const mouseEnergy = Math.max(0, input.clicks) * 1.4 + Math.max(0, input.mouseMeters) * 4.5;
  const totalEnergy = keys + mouseEnergy;
  const keyboardShare = totalEnergy > 0 ? Math.round((keys / totalEnergy) * 100) : 50;
  const x = Math.min(94, Math.max(6, keyboardShare));

  const activeMins = Math.max(0.25, input.activeSecs / 60);
  const kpm = Math.round(keys / activeMins);
  // 用对数曲线把 0..180 kpm 平滑映射到 10..92，兼顾轻聊与高速编码
  const paceNorm = totalEnergy > 0 ? Math.min(1, Math.log1p(kpm) / Math.log1p(160)) : 0.5;
  const y = Math.min(92, Math.max(8, Math.round(paceNorm * 84 + 8)));

  return { x, y, keyboardShare, kpm };
}

/** 将组合键文本（如 "Ctrl+Shift+P"）还原成对应的 87 键 TKL 键码集合（用于参考图 1 右下角“高亮快捷键键位”开关）。 */
export function comboToKeyCodes(combo: string): string[] {
  const out: string[] = [];
  for (const raw of combo.split('+')) {
    const token = raw.trim();
    if (!token) continue;
    if (token === 'Ctrl') {
      out.push('ControlLeft', 'ControlRight');
    } else if (token === 'Shift') {
      out.push('ShiftLeft', 'ShiftRight');
    } else if (token === 'Alt') {
      out.push('AltLeft', 'AltRight');
    } else if (token === 'Win') {
      out.push('MetaLeft', 'MetaRight');
    } else if (token.length === 1 && /^[A-Z]$/i.test(token)) {
      out.push(`Key${token.toUpperCase()}`);
    } else if (token.length === 1 && /^[0-9]$/.test(token)) {
      out.push(`Digit${token}`);
    } else {
      const map: Record<string, string> = {
        Esc: 'Escape',
        '`': 'Backquote',
        '-': 'Minus',
        '=': 'Equal',
        '[': 'BracketLeft',
        ']': 'BracketRight',
        '\\': 'Backslash',
        ';': 'Semicolon',
        "'": 'Quote',
        ',': 'Comma',
        '.': 'Period',
        '/': 'Slash',
        '↑': 'ArrowUp',
        '↓': 'ArrowDown',
        '←': 'ArrowLeft',
        '→': 'ArrowRight',
        PgUp: 'PageUp',
        PgDn: 'PageDown',
        Del: 'Delete',
        Ins: 'Insert',
        PrtSc: 'PrintScreen',
        ScrLk: 'ScrollLock',
        Menu: 'ContextMenu',
      };
      out.push(map[token] ?? token);
    }
  }
  return out;
}

/** 将 ClipFlow 的 global-hotkey 字符串（如 "Ctrl+Shift+A" / "Super+Space"）解析为 W3C 键码集合 */
export function hotkeyAccelToCodes(accel: string): string[] {
  if (!accel?.trim()) return [];
  const codes: string[] = [];
  for (const raw of accel.split('+')) {
    const t = raw.trim().toLowerCase();
    if (!t) continue;
    if (t === 'ctrl' || t === 'control' || t === 'commandorcontrol') codes.push('ControlLeft');
    else if (t === 'alt' || t === 'option') codes.push('AltLeft');
    else if (t === 'shift') codes.push('ShiftLeft');
    else if (t === 'super' || t === 'meta' || t === 'win' || t === 'cmd' || t === 'command')
      codes.push('MetaLeft');
    else if (t === 'space') codes.push('Space');
    else if (t === 'enter' || t === 'return') codes.push('Enter');
    else if (t === 'tab') codes.push('Tab');
    else if (t === 'esc' || t === 'escape') codes.push('Escape');
    else if (t === 'printscreen' || t === 'prtsc') codes.push('PrintScreen');
    else if (t === 'insert') codes.push('Insert');
    else if (t === 'delete' || t === 'del') codes.push('Delete');
    else if (t === 'home') codes.push('Home');
    else if (t === 'end') codes.push('End');
    else if (t === 'pageup') codes.push('PageUp');
    else if (t === 'pagedown') codes.push('PageDown');
    else if (t === 'up') codes.push('ArrowUp');
    else if (t === 'down') codes.push('ArrowDown');
    else if (t === 'left') codes.push('ArrowLeft');
    else if (t === 'right') codes.push('ArrowRight');
    else if (/^f([1-9]|1[0-2])$/.test(t)) codes.push(t.toUpperCase());
    else if (/^[a-z]$/.test(t)) codes.push(`Key${t.toUpperCase()}`);
    else if (/^[0-9]$/.test(t)) codes.push(`Digit${t}`);
    else if (t === '`') codes.push('Backquote');
    else if (t === '-') codes.push('Minus');
    else if (t === '=') codes.push('Equal');
    else if (t === '[') codes.push('BracketLeft');
    else if (t === ']') codes.push('BracketRight');
    else if (t === '\\') codes.push('Backslash');
    else if (t === ';') codes.push('Semicolon');
    else if (t === "'") codes.push('Quote');
    else if (t === ',') codes.push('Comma');
    else if (t === '.') codes.push('Period');
    else if (t === '/') codes.push('Slash');
  }
  return codes;
}
