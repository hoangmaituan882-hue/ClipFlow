// 选区坐标持久化（独立于 SelectionPanel 表单，避免 CaptureView 冷启动静态引入 SelectionPanel）。

import type { Rect } from './geometry';

const lastKey = (monitor: number) => `dato.capture.lastSelection.${monitor}`;

/** 记下这次截图的选区（完成截图时调）。浏览器存储不可用就算了，只是少了"上一次选区" */
export function rememberSelection(monitor: number, r: Rect) {
  try {
    localStorage.setItem(lastKey(monitor), JSON.stringify(r));
  } catch {
    /* 存不了就不记 */
  }
}

export function lastSelection(monitor: number): Rect | null {
  try {
    const raw = localStorage.getItem(lastKey(monitor));
    if (!raw) return null;
    const r = JSON.parse(raw) as Rect;
    return [r.x, r.y, r.width, r.height].every(Number.isFinite) && r.width > 0 && r.height > 0 ? r : null;
  } catch {
    return null;
  }
}
