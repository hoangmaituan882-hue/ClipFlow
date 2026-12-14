// 全屏视觉时间线（FramesTimelinePage）纯数据分组与聚合模型：
// - 按小时将跨应用截图归组并保留每帧在全局列表中的精确索引（确保 Lightbox 左右无缝翻阅全天）
// - 提取每小时涉及的去重应用列表（供小时标题行展示紧凑应用图标串）

import type { SrFrameItem } from '@/lib/types';

export interface FrameHourAppBadge {
  appId: number;
  appName: string;
  appIcon: string | null;
  appColor: string | null;
  count: number;
}

export interface FrameHourGroup {
  hour: number;
  label: string;
  items: { frame: SrFrameItem; globalIndex: number }[];
  apps: FrameHourAppBadge[];
}

export function formatHourRangeLabel(hour: number): string {
  const a = String(hour).padStart(2, '0');
  const b = String((hour + 1) % 24).padStart(2, '0');
  return `${a}:00 – ${b}:00`;
}

/** 将有序帧列表按本地小时归组，保持传入顺序（最新在前或最早在前）不变。 */
export function groupFramesByHour(frames: readonly SrFrameItem[]): FrameHourGroup[] {
  const groups: FrameHourGroup[] = [];
  const byHour = new Map<number, FrameHourGroup>();

  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]!;
    const hour = new Date(frame.tsMs).getHours();
    let grp = byHour.get(hour);
    if (!grp) {
      grp = {
        hour,
        label: formatHourRangeLabel(hour),
        items: [],
        apps: [],
      };
      byHour.set(hour, grp);
      groups.push(grp);
    }
    grp.items.push({ frame, globalIndex: i });
  }

  for (const grp of groups) {
    const appMap = new Map<number, FrameHourAppBadge>();
    for (const { frame } of grp.items) {
      const prev = appMap.get(frame.appId);
      if (prev) {
        prev.count += 1;
      } else {
        appMap.set(frame.appId, {
          appId: frame.appId,
          appName: frame.appName,
          appIcon: frame.appIcon,
          appColor: frame.appColor,
          count: 1,
        });
      }
    }
    grp.apps = Array.from(appMap.values()).sort((a, b) => b.count - a.count);
  }

  return groups;
}

/** 计算当日最早帧到最晚帧的跨度标签（如 `11:13–12:09 · 56 分钟`）。 */
export function formatRecordSpan(firstTsMs: number | null, lastTsMs: number | null, isZh: boolean): string | null {
  if (!firstTsMs || !lastTsMs || lastTsMs < firstTsMs) return null;
  const fmt = (ms: number) => {
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const spanMins = Math.max(1, Math.round((lastTsMs - firstTsMs) / 60_000));
  const dur =
    spanMins >= 60
      ? isZh
        ? `${Math.floor(spanMins / 60)} 小时${spanMins % 60 > 0 ? ` ${spanMins % 60} 分钟` : ''}`
        : `${Math.floor(spanMins / 60)}h${spanMins % 60 > 0 ? ` ${spanMins % 60}m` : ''}`
      : isZh
        ? `${spanMins} 分钟`
        : `${spanMins} min`;
  return `${fmt(firstTsMs)}–${fmt(lastTsMs)} · ${dur}`;
}
