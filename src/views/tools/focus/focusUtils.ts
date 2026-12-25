// 专注计时器前端纯工具函数（等宽读数、实时净专注推算、标题回退与语义色板）。

import type { FocusTimerSnapshot } from '@/lib/types/focus';

export const CATEGORY_SWATCHES = [
  '#007aff',
  '#34c759',
  '#ff9500',
  '#af52de',
  '#5856d6',
  '#30b0c7',
  '#ff2d55',
  '#ff3b30',
] as const;

export const DURATION_PRESETS_MIN = [15, 25, 45, 60] as const;

/** 根据后端快照与当前本地时间戳推算净专注毫秒数（运行中线性外推，暂停/空闲保持精确值）。 */
export function computeLiveNetMs(snap: FocusTimerSnapshot | null, nowMs: number): number {
  if (!snap || !snap.active) return 0;
  if (snap.status === 'running' && snap.runningSinceMs != null) {
    return Math.max(0, snap.baseFocusMs + Math.max(0, nowMs - snap.runningSinceMs));
  }
  return Math.max(0, snap.netFocusMs);
}

/** 将毫秒格式化为 MM:SS（满 1 小时为 H:MM:SS）。 */
export function formatMmSs(ms: number, floor: boolean): string {
  const secs = Math.max(0, floor ? Math.floor(ms / 1000) : Math.ceil(ms / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** 格式化当前活跃计时器读数（含 Soft Overtime `+MM:SS`）。 */
export function formatSnapshotClock(
  snap: FocusTimerSnapshot,
  nowMs: number,
): { text: string; overtime: boolean } {
  const liveNet = computeLiveNetMs(snap, nowMs);
  if (snap.mode === 'countdown' && snap.targetMs != null && snap.targetMs > 0) {
    if (liveNet >= snap.targetMs) {
      return { text: `+${formatMmSs(liveNet - snap.targetMs, true)}`, overtime: true };
    }
    return { text: formatMmSs(snap.targetMs - liveNet, false), overtime: false };
  }
  return { text: formatMmSs(liveNet, true), overtime: false };
}

/** 紧凑复盘时长（中/英/日自适应）。 */
export function formatFocusDuration(ms: number, lang: string): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return lang.startsWith('zh') ? '0分钟' : lang.startsWith('ja') ? '0分' : '0m';
  }
  const totalSecs = Math.round(ms / 1000);
  if (totalSecs < 60) {
    const s = Math.max(1, totalSecs);
    return lang.startsWith('zh') || lang.startsWith('ja') ? `${s}秒` : `${s}s`;
  }
  const totalMins = Math.round(ms / 60_000);
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  if (lang.startsWith('zh')) {
    return h > 0 ? (m > 0 ? `${h}小时${m}分` : `${h}小时`) : `${m}分钟`;
  }
  if (lang.startsWith('ja')) {
    return h > 0 ? (m > 0 ? `${h}時間${m}分` : `${h}時間`) : `${m}分`;
  }
  return h > 0 ? (m > 0 ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
}

/** 极短时长标签（如 `25m` / `1h 10m` / `45s`），适合列表与胶囊。 */
export function formatCompactDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  const totalSecs = Math.round(ms / 1000);
  if (totalSecs < 60) return `${Math.max(1, totalSecs)}s`;
  const totalMins = Math.round(ms / 60_000);
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  if (h <= 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function formatClockHm(tsMs: number): string {
  const d = new Date(tsMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatSessionDayTime(tsMs: number, lang: string): string {
  const d = new Date(tsMs);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hm = formatClockHm(tsMs);
  if (sameDay) return hm;
  const md = lang.startsWith('zh')
    ? `${d.getMonth() + 1}/${d.getDate()}`
    : `${d.getMonth() + 1}/${d.getDate()}`;
  return `${md} ${hm}`;
}

/** 生成统一的任务显示名：优先用户标题，其次 `大类 · 小类`，最后回退文案。 */
export function resolveFocusLabel(
  item: {
    taskTitle?: string | null;
    categoryName?: string | null;
    subcategoryName?: string | null;
  },
  fallback: string,
): string {
  const title = item.taskTitle?.trim();
  const catPath = resolveCategoryPath(item.categoryName, item.subcategoryName);
  if (title) return title;
  if (catPath) return catPath;
  return fallback;
}

export function resolveCategoryPath(
  categoryName?: string | null,
  subcategoryName?: string | null,
): string {
  return [categoryName?.trim(), subcategoryName?.trim()].filter(Boolean).join(' · ');
}
