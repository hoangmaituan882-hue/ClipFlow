// 目标语言胶囊（中 / 英 / 日）与下拉模式的纯状态与拖拽排序模型。

import type { QuickTargetLang, TranslateTargetMode } from '@/lib/types';

export const QUICK_TARGET_LANGS: readonly QuickTargetLang[] = ['zh', 'en', 'ja'] as const;

/** 指针水平移动超过该像素阈值才视为拖拽排序，否则视为普通点击切换语言 */
export const CAPSULE_DRAG_THRESHOLD_PX = 5;

export function isQuickTargetLang(lang: string): lang is QuickTargetLang {
  return lang === 'zh' || lang === 'en' || lang === 'ja';
}

export function normalizeTargetMode(raw?: string | null): TranslateTargetMode {
  return raw === 'capsule' ? 'capsule' : 'dropdown';
}

/** 保证返回始终是 zh / en / ja 三门语言的无重复全排列 */
export function normalizeQuickTargets(raw?: readonly string[] | null): QuickTargetLang[] {
  const out: QuickTargetLang[] = [];
  if (raw) {
    for (const item of raw) {
      const code = item.trim();
      if (isQuickTargetLang(code) && !out.includes(code)) {
        out.push(code);
      }
    }
  }
  for (const lang of QUICK_TARGET_LANGS) {
    if (!out.includes(lang)) out.push(lang);
  }
  return out;
}

/** 方案 A：胶囊模式默认取首位语言，下拉模式恢复用户设置的 targetLanguage（默认 auto） */
export function resolveInitialTarget(
  mode: TranslateTargetMode,
  quickTargets: readonly QuickTargetLang[],
  dropdownTarget?: string | null,
): string {
  if (mode === 'capsule') {
    return quickTargets[0] ?? 'zh';
  }
  const trimmed = dropdownTarget?.trim();
  return trimmed ? trimmed : 'auto';
}

/** 将数组中的元素从 fromIndex 移动到 toIndex，返回新数组 */
export function reorderQuickTargets(
  order: readonly QuickTargetLang[],
  fromIndex: number,
  toIndex: number,
): QuickTargetLang[] {
  const len = order.length;
  if (len === 0) return [];
  const from = Math.max(0, Math.min(len - 1, fromIndex));
  const to = Math.max(0, Math.min(len - 1, toIndex));
  const next = [...order];
  if (from === to) return next;
  const [moved] = next.splice(from, 1);
  if (moved) next.splice(to, 0, moved);
  return next;
}

/** 将指定语言提升到首位（设置页点击快捷选择默认语言时使用） */
export function promoteQuickTarget(order: readonly QuickTargetLang[], lang: QuickTargetLang): QuickTargetLang[] {
  const idx = order.indexOf(lang);
  if (idx <= 0) return [...order];
  return reorderQuickTargets(order, idx, 0);
}

/** 按水平拖拽偏移量计算当前命中的目标槽位索引 */
export function computeDragTargetIndex(
  fromIndex: number,
  dx: number,
  slotStride: number,
  count: number,
): number {
  if (count <= 1 || slotStride <= 0) return Math.max(0, Math.min(count - 1, fromIndex));
  const shifted = Math.round(fromIndex + dx / slotStride);
  return Math.max(0, Math.min(count - 1, shifted));
}

/** 计算拖拽过程中某个非被拖兄弟项需要让出的水平位移（px） */
export function computeSiblingShift(
  index: number,
  fromIndex: number,
  targetIndex: number,
  slotStride: number,
): number {
  if (index === fromIndex || fromIndex === targetIndex || slotStride <= 0) return 0;
  if (fromIndex < targetIndex && index > fromIndex && index <= targetIndex) {
    return -slotStride;
  }
  if (fromIndex > targetIndex && index >= targetIndex && index < fromIndex) {
    return slotStride;
  }
  return 0;
}

/** 对拖拽偏移做轨道范围约束，超出两端时施加轻微橡皮筋阻尼（最多 4px） */
export function clampDragDelta(
  dx: number,
  fromIndex: number,
  slotStride: number,
  count: number,
): number {
  if (count <= 1 || slotStride <= 0) return 0;
  const minDx = -fromIndex * slotStride;
  const maxDx = (count - 1 - fromIndex) * slotStride;
  if (dx < minDx) {
    const over = minDx - dx;
    return minDx - 4 * (1 - 1 / (1 + over / 14));
  }
  if (dx > maxDx) {
    const over = dx - maxDx;
    return maxDx + 4 * (1 - 1 / (1 + over / 14));
  }
  return dx;
}

/**
 * 拖拽完成后的目标语言收敛逻辑：
 * - 若首位（默认语言）发生变化，立即切到新的首位语言并触发重翻；
 * - 若仅 2/3 位互换，保持当前激活语言不变，静默保存顺序、不发多余请求。
 */
export function resolvePostReorderTarget(
  prevOrder: readonly QuickTargetLang[],
  nextOrder: readonly QuickTargetLang[],
  activeTarget: string,
): { nextTarget: string; defaultChanged: boolean } {
  if (nextOrder[0] && nextOrder[0] !== prevOrder[0]) {
    return { nextTarget: nextOrder[0], defaultChanged: true };
  }
  return { nextTarget: activeTarget, defaultChanged: false };
}

/** 点击交换（⇅）按钮时，计算新的目标语言（胶囊模式下保证始终落在三门胶囊语言内） */
export function resolveSwapTarget(
  mode: TranslateTargetMode,
  quickTargets: readonly QuickTargetLang[],
  src: string,
  dst: string,
): string {
  if (mode !== 'capsule') {
    return src === 'auto' ? 'auto' : src;
  }
  if (isQuickTargetLang(src)) return src;
  return quickTargets.find((lang) => lang !== dst) ?? quickTargets[0] ?? 'zh';
}
