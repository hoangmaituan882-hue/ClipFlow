import type { ScreenStage } from '@/lib/types';

export function dayKeyOf(tsMs: number): string {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function todayDayKey(): string {
  return dayKeyOf(Date.now());
}

export function shiftDayKey(dayKey: string, deltaDays: number): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, (d || 1) + deltaDays);
  const ny = dt.getFullYear();
  const nm = String(dt.getMonth() + 1).padStart(2, '0');
  const nd = String(dt.getDate()).padStart(2, '0');
  return `${ny}-${nm}-${nd}`;
}

/** 真实本地日历日边界 `[00:00:00.000, 次日 00:00:00.000)`，自动适配 23h/25h 夏令时日（P2-10）。 */
export function localDayBoundsMs(dayKey: string): { start: number; end: number } {
  const [y, m, d] = dayKey.split('-').map(Number);
  const year = y || 2026;
  const monthIdx = (m || 1) - 1;
  const day = d || 1;
  const start = new Date(year, monthIdx, day, 0, 0, 0, 0).getTime();
  const end = new Date(year, monthIdx, day + 1, 0, 0, 0, 0).getTime();
  return { start, end };
}

/** 与后端一致的 O(N log N) 并集分期汇总（活跃优先级 `flow > create > browse > distract`，绝不重复累加，P1-07 / P2-10）。 */
export function computeStageTotalsUnion(
  sessions: readonly { startMs: number; endMs: number; stage: string }[],
  winStartMs: number,
  winEndMs: number,
): { flowMs: number; createMs: number; browseMs: number; distractMs: number; activeMs: number } {
  const stageIdx = (st: string): number => {
    switch (st) {
      case 'flow':
        return 0;
      case 'create':
        return 1;
      case 'browse':
        return 2;
      case 'distract':
        return 3;
      default:
        return -1;
    }
  };
  const events: Array<[number, number, number]> = [];
  for (const s of sessions) {
    const idx = stageIdx(s.stage);
    if (idx < 0) continue;
    const a = Math.max(winStartMs, s.startMs);
    const b = Math.min(winEndMs, s.endMs);
    if (b <= a) continue;
    events.push([a, 1, idx], [b, -1, idx]);
  }
  if (events.length === 0) {
    return { flowMs: 0, createMs: 0, browseMs: 0, distractMs: 0, activeMs: 0 };
  }
  events.sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
  const counts = [0, 0, 0, 0];
  const totals = [0, 0, 0, 0];
  let prevTs: number | null = null;
  let i = 0;
  while (i < events.length) {
    const ts = events[i]![0];
    if (prevTs !== null && ts > prevTs) {
      const dt = ts - prevTs;
      for (let k = 0; k < 4; k += 1) {
        if (counts[k]! > 0) {
          totals[k] = totals[k]! + dt;
          break;
        }
      }
    }
    while (i < events.length && events[i]![0] === ts) {
      const ev = events[i]!;
      counts[ev[2]] = counts[ev[2]]! + ev[1];
      i += 1;
    }
    prevTs = ts;
  }
  const flowMs = totals[0]!;
  const createMs = totals[1]!;
  const browseMs = totals[2]!;
  const distractMs = totals[3]!;
  return {
    flowMs,
    createMs,
    browseMs,
    distractMs,
    activeMs: flowMs + createMs + browseMs + distractMs,
  };
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  const totalMins = Math.round(ms / 60_000);
  if (totalMins < 1) {
    const secs = Math.max(1, Math.round(ms / 1000));
    return `${secs}s`;
  }
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  if (h <= 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

export function formatDurationLong(ms: number, lang: string): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return lang.startsWith('zh') ? '0分钟' : lang.startsWith('ja') ? '0分' : '0m';
  }
  const totalMins = Math.round(ms / 60_000);
  if (totalMins < 1) {
    const secs = Math.max(1, Math.round(ms / 1000));
    return lang.startsWith('zh') ? `${secs}秒` : lang.startsWith('ja') ? `${secs}秒` : `${secs}s`;
  }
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

export function formatClock(tsMs: number): string {
  const d = new Date(tsMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function formatClockWithSecs(tsMs: number): string {
  const d = new Date(tsMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(
    d.getSeconds(),
  ).padStart(2, '0')}`;
}

export function formatRelativeAgo(tsMs: number, isZh: boolean, nowMs = Date.now()): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return '—';
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 60) return isZh ? '刚刚' : 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return isZh ? `${diffMin} 分钟前` : `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return isZh ? `${diffHr} 小时前` : `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return isZh ? '昨天' : 'Yesterday';
  if (diffDay < 30) return isZh ? `${diffDay} 天前` : `${diffDay}d ago`;
  const dt = new Date(tsMs);
  return `${dt.getMonth() + 1}/${dt.getDate()}`;
}

export function formatSignedDeltaMs(deltaMs: number): string {
  const abs = Math.abs(deltaMs);
  if (abs < 60_000) return '0m';
  const sign = deltaMs >= 0 ? '+' : '−';
  return `${sign}${formatDuration(abs)}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 1) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

export function stageColorVar(stage: ScreenStage | string): string {
  switch (stage) {
    case 'flow':
      return 'var(--st-flow)';
    case 'create':
      return 'var(--st-create)';
    case 'distract':
      return 'var(--st-distract)';
    case 'away':
      return 'var(--st-away)';
    default:
      return 'var(--st-browse)';
  }
}

export function stageSoftVar(stage: ScreenStage | string): string {
  switch (stage) {
    case 'flow':
      return 'var(--st-flow-soft)';
    case 'create':
      return 'var(--st-create-soft)';
    case 'distract':
      return 'var(--st-distract-soft)';
    case 'away':
      return 'var(--st-hover)';
    default:
      return 'var(--st-browse-soft)';
  }
}

export function fallbackColorForName(name: string): string {
  const palette = ['#5856d6', '#2f6fe4', '#348aa7', '#1f8a4c', '#d65a3f', '#8b5cf6', '#c2410c'];
  let h = 0;
  for (let i = 0; i < name.length; i++) {
    h = (h * 31 + name.charCodeAt(i)) | 0;
  }
  return palette[Math.abs(h) % palette.length]!;
}
