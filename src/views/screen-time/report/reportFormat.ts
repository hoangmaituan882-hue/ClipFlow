// 周期报告共享格式化、暖色数据调色板与分享隐私脱敏工具（移植自 Mystic-Stars/echo `DESIGN.md` + `convert`）。

import type { PeriodReportPayload, ReportAppItem, ReportPeriodKind } from '@/lib/types';

/** Echo 固定柔和大地数据色板（不刺眼、暗亮模式共用） */
export const REPORT_DATA_COLORS = [
  '#F2894E',
  '#4FB3A0',
  '#5B9BE0',
  '#E8B84A',
  '#E58FA5',
  '#8F86D9',
  '#8DB872',
  '#B9A089',
] as const;

export function reportDataColor(index: number): string {
  return REPORT_DATA_COLORS[Math.abs(index) % REPORT_DATA_COLORS.length]!;
}

export function formatReportDurationParts(secs: number): { hours: number; minutes: number } {
  const mins = Math.max(0, Math.floor(secs / 60));
  return { hours: Math.floor(mins / 60), minutes: mins % 60 };
}

export function formatReportDuration(secs: number, isZh = true): string {
  const { hours, minutes } = formatReportDurationParts(secs);
  if (!isZh) {
    if (hours === 0 && minutes === 0) return '< 1m';
    if (hours === 0) return `${minutes}m`;
    if (minutes === 0) return `${hours}h`;
    return `${hours}h ${minutes}m`;
  }
  if (hours === 0 && minutes === 0) return '不到 1 分钟';
  if (hours === 0) return `${minutes} 分钟`;
  if (minutes === 0) return `${hours} 小时`;
  return `${hours} 小时 ${minutes} 分`;
}

export function formatReportCount(n: number, isZh = true): string {
  const v = Math.max(0, Math.round(n));
  if (isZh && v >= 10_000) {
    const w = (v / 10_000).toFixed(1).replace(/\.0$/, '');
    return `${w} 万`;
  }
  if (!isZh && v >= 1_000_000) {
    return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (!isZh && v >= 10_000) {
    return `${(v / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return v.toLocaleString('en-US');
}

export function formatReportDistance(mm: number): string {
  const m = Math.max(0, mm) / 1000;
  if (m < 1000) {
    return `${Math.round(m)} m`;
  }
  const km = (m / 1000).toFixed(1).replace(/\.0$/, '');
  return `${km} km`;
}

export function formatDeltaPill(
  kind: ReportPeriodKind,
  deltaSecs: number,
  prevTotalSecs: number,
  isZh = true,
): string | null {
  if (prevTotalSecs <= 0) return null;
  const absMins = Math.floor(Math.abs(deltaSecs) / 60);
  const prevWord = isZh
    ? kind === 'week'
      ? '上周'
      : kind === 'month'
        ? '上月'
        : '去年'
    : kind === 'week'
      ? 'last week'
      : kind === 'month'
        ? 'last month'
        : 'last year';
  if (absMins === 0) {
    return isZh ? `和${prevWord}差不多` : `Same as ${prevWord}`;
  }
  const dur = formatReportDuration(Math.abs(deltaSecs), isZh);
  if (isZh) {
    return deltaSecs > 0 ? `比${prevWord}多 ${dur}` : `比${prevWord}少 ${dur}`;
  }
  return deltaSecs > 0 ? `+${dur} vs ${prevWord}` : `-${dur} vs ${prevWord}`;
}

export function weekdayShortLabel(weekday: number, isZh = true): string {
  const zh = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  const en = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const idx = Math.max(0, Math.min(6, weekday - 1));
  return isZh ? zh[idx]! : en[idx]!;
}

export function shortMonthDay(dayKey: string): string {
  const parts = dayKey.split('-');
  if (parts.length !== 3) return dayKey;
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

/** 分享隐私脱敏：按类别生成匿名应用标签，不泄露具体软件名与图标。 */
export function maskedAppLabel(app: Pick<ReportAppItem, 'stage' | 'displayName'>, rankIndex: number, hideApps: boolean, isZh = true): string {
  if (!hideApps) return app.displayName;
  const num = rankIndex + 1;
  switch (app.stage) {
    case 'flow':
      return isZh ? `专注工具 #${num}` : `Focus App #${num}`;
    case 'create':
      return isZh ? `创作办公 #${num}` : `Work App #${num}`;
    case 'distract':
      return isZh ? `休闲娱乐 #${num}` : `Leisure App #${num}`;
    default:
      return isZh ? `常用软件 #${num}` : `App #${num}`;
  }
}

export function maskedFocusAppLabel(
  appName: string,
  stage: string,
  hideApps: boolean,
  isZh = true,
): string {
  if (!hideApps) return appName;
  switch (stage) {
    case 'flow':
      return isZh ? '某个专注工具' : 'a focus app';
    case 'create':
      return isZh ? '某个创作工具' : 'a work app';
    case 'distract':
      return isZh ? '某个娱乐软件' : 'a leisure app';
    default:
      return isZh ? '某个常用软件' : 'an app';
  }
}

export function stepReportAnchor(kind: ReportPeriodKind, anchorDayKey: string, dir: -1 | 1): string {
  const [y, m, d] = anchorDayKey.split('-').map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
  if (kind === 'week') {
    dt.setDate(dt.getDate() + dir * 7);
  } else if (kind === 'month') {
    dt.setDate(1);
    dt.setMonth(dt.getMonth() + dir);
  } else {
    dt.setFullYear(dt.getFullYear() + dir);
  }
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function lastWeekMondayKey(): string {
  const now = new Date();
  const mondayOffset = (now.getDay() + 6) % 7;
  now.setDate(now.getDate() - mondayOffset - 7);
  const yy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function reportKindLabel(kind: ReportPeriodKind, isZh = true): string {
  if (isZh) {
    return kind === 'week' ? '周报' : kind === 'month' ? '月报' : '年度回响';
  }
  return kind === 'week' ? 'Weekly' : kind === 'month' ? 'Monthly' : 'Annual';
}

export function reportDefaultFilename(
  report: PeriodReportPayload,
  mode: 'long' | 'card',
  cardIndex?: number,
): string {
  const suffix = mode === 'card' && typeof cardIndex === 'number' ? `-card${cardIndex + 1}` : '-long';
  return `ClipFlow-${report.kind}-${report.startDayKey}${suffix}.png`;
}

export interface ReportBarBucket {
  key: string;
  label: string;
  showLabel: boolean;
  tooltipTitle: string;
  secs: number;
  perAppSecs: number[];
  otherSecs: number;
}

const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/**
 * 将周期每日明细智能聚合为柱状图桶：
 * - 年度报告：按 12 个自然月聚合（避免 365 天被截断或挤成发丝）；
 * - 月报卡片视图（9:16 窄幅）：按周聚合为 4–5 根柱（覆盖整月不丢前半月）；
 * - 周报 / 月报长图：保持逐日明细。
 */
export function buildPeriodBars(
  report: Pick<PeriodReportPayload, 'kind' | 'daily'>,
  isZh: boolean,
  mode: 'long' | 'card' = 'long',
): ReportBarBucket[] {
  const daily = report.daily;
  if (daily.length === 0) return [];
  const appSlots = daily[0]?.perAppSecs.length ?? 0;

  if (report.kind === 'year') {
    const byMonth = new Map<string, { monthNum: number; secs: number; perAppSecs: number[]; otherSecs: number }>();
    for (const d of daily) {
      const ym = d.dayKey.slice(0, 7);
      const monthNum = Math.max(1, Math.min(12, Number(d.dayKey.slice(5, 7)) || 1));
      let cur = byMonth.get(ym);
      if (!cur) {
        cur = { monthNum, secs: 0, perAppSecs: Array.from({ length: appSlots }, () => 0), otherSecs: 0 };
        byMonth.set(ym, cur);
      }
      cur.secs += d.secs;
      cur.otherSecs += d.otherSecs;
      for (let i = 0; i < appSlots; i++) {
        cur.perAppSecs[i] = (cur.perAppSecs[i] ?? 0) + (d.perAppSecs[i] ?? 0);
      }
    }
    const entries = Array.from(byMonth.entries());
    return entries.map(([ym, m], idx) => {
      const lbl = isZh ? `${m.monthNum}月` : EN_MONTHS[m.monthNum - 1] ?? `${m.monthNum}`;
      return {
        key: ym,
        label: lbl,
        showLabel: mode === 'long' ? true : idx % 2 === 0 || idx === entries.length - 1,
        tooltipTitle: ym,
        secs: m.secs,
        perAppSecs: m.perAppSecs,
        otherSecs: m.otherSecs,
      };
    });
  }

  if (report.kind === 'month' && mode === 'card' && daily.length > 10) {
    const buckets: ReportBarBucket[] = [];
    for (let start = 0; start < daily.length; start += 7) {
      const slice = daily.slice(start, start + 7);
      const weekIdx = Math.floor(start / 7) + 1;
      const perAppSecs = Array.from({ length: appSlots }, () => 0);
      let secs = 0;
      let otherSecs = 0;
      for (const d of slice) {
        secs += d.secs;
        otherSecs += d.otherSecs;
        for (let i = 0; i < appSlots; i++) {
          perAppSecs[i] = (perAppSecs[i] ?? 0) + (d.perAppSecs[i] ?? 0);
        }
      }
      const firstKey = slice[0]!.dayKey;
      const lastKey = slice[slice.length - 1]!.dayKey;
      buckets.push({
        key: `${firstKey}..${lastKey}`,
        label: isZh ? `第${weekIdx}周` : `W${weekIdx}`,
        showLabel: true,
        tooltipTitle: `${shortMonthDay(firstKey)}–${shortMonthDay(lastKey)}`,
        secs,
        perAppSecs,
        otherSecs,
      });
    }
    return buckets;
  }

  const n = daily.length;
  return daily.map((d, idx) => ({
    key: d.dayKey,
    label: n <= 7 ? weekdayShortLabel(d.weekday, isZh) : shortMonthDay(d.dayKey),
    showLabel: n <= 7 || idx % 5 === 0 || idx === n - 1,
    tooltipTitle: d.dayKey,
    secs: d.secs,
    perAppSecs: d.perAppSecs,
    otherSecs: d.otherSecs,
  }));
}
