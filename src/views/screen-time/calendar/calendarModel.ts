// Drifty 风格「日历」页纯几何与聚合模型（无副作用，便于单元测试）：
// - 移植并适配自 Drifty (AGPL-3.0, edgethink00/drifty)：
//   * timelineZoom.ts（100%–300% 缩放档位）
//   * weekCardBlocks.ts（相邻同应用合并 + 短切换折叠至邻近主活动 + 折叠后二次合并）
//   * yourDayLaneNotes.tsx（laneCardPlaces 比例锚定/顶部借位 + laneShortRuns 连续短块折叠为 +N 摘要卡）
// - 智能活跃时段裁剪（compact / full）：默认只展示含活跃记录的紧凑小时窗口，消除大面积空白行

import type { DayOverview, ScreenStage, SrSessionItem } from '@/lib/types';

export type DriftyCalendarMode = 'day' | 'week';
export type DriftyColorMode = 'productivity' | 'category';
export type DriftyHourScope = 'compact' | 'full';
export type ProductivityGroup = 'focus' | 'neutral' | 'distract';

export const DRIFTY_ZOOM_STEPS = [100, 125, 150, 175, 200, 250, 300] as const;
export const DRIFTY_ZOOM_DEFAULT = 100;
export const DRIFTY_BASE_ROW_PX = 42;

/** 单条活动卡片舒适单行底高（px），与 Drifty LANE_ONE_LINE_PX 思路一致，留足图标与圆角呼吸感。 */
export const DRIFTY_LANE_MIN_CARD_PX = 28;
/** 紧邻短块折叠阈值（参考 Drifty weekCardBlocks.ts）。 */
const MERGE_SAME_GAP_MS = 10 * 60_000;
const TOUCH_GAP_MS = 2 * 60_000;
const SHORT_FRAGMENT_MS = 3 * 60_000;
const MIN_SESSION_MS = 10_000;
const LONE_MIN_DURATION_MS = 60_000;

export interface DriftyVisibleHours {
  startHour: number;
  endHour: number; // inclusive 0..23
  hours: number[];
}

export interface DriftyMatrixBlock {
  id: string;
  sessionId: number;
  hour: number;
  startMin: number;
  endMin: number;
  leftPct: number;
  widthPct: number;
  group: ProductivityGroup;
  categoryKey: string;
  categoryLabelZh: string;
  categoryLabelEn: string;
  color: string;
  session: SrSessionItem;
}

export interface DriftySubActivity {
  key: string;
  appId: number | null;
  title: string;
  appName: string;
  durationMs: number;
  iconRelPath: string | null;
  appColor: string | null;
  color: string;
  session: SrSessionItem;
}

export interface DriftyActivityStrip {
  id: string;
  sessionIds: number[];
  primarySession: SrSessionItem;
  startHourFloat: number;
  endHourFloat: number;
  startMs: number;
  endMs: number;
  durationMs: number;
  title: string;
  group: ProductivityGroup;
  categoryKey: string;
  categoryLabelZh: string;
  categoryLabelEn: string;
  color: string;
  iconRelPath: string | null;
  appColor: string | null;
  /** 折叠进此卡片的其他应用/短切换数量（用于显示 +N 徽章）。 */
  foldedCount: number;
  /** 本卡片内按应用/窗口汇总的明细项（按时长降序），供悬浮/点击浮卡展开。 */
  subItems: DriftySubActivity[];
}

export interface DriftyPlacedLaneCard {
  id: string;
  strip: DriftyActivityStrip;
  /** 连续短卡合并成一条 run 卡时的全部源条（单卡时仅含自身）。 */
  strips: DriftyActivityStrip[];
  top: number;
  height: number;
  /** 被上方短卡借走的顶部像素高度，当前卡文案由此向下让位（Drifty Option B）。 */
  contentOffset: number;
  borrowing: boolean;
  isRun: boolean;
  foldedCount: number;
  totalDurationMs: number;
  sessionIds: number[];
  subItems: DriftySubActivity[];
}

export interface DriftyCategoryStat {
  key: string;
  labelZh: string;
  labelEn: string;
  color: string;
  durationMs: number;
}

export interface DriftyAppUsageStat {
  key: string;
  appId: number | null;
  label: string;
  iconRelPath: string | null;
  fallbackColor: string | null;
  durationMs: number;
}

export interface DriftyInspectorMetrics {
  recordedMs: number;
  focusMs: number;
  neutralMs: number;
  distractMs: number;
  focusPct: number;
  activeSpanHours: number;
  longestFocusMs: number;
  activityCount: number;
  avgActivityMs: number;
  categories: DriftyCategoryStat[];
  apps: DriftyAppUsageStat[];
}

export const DRIFTY_FILTER_DOTS: Record<ProductivityGroup, string[]> = {
  focus: ['#3d7d5e', '#4c9473'],
  neutral: ['#6d76a8', '#838ab8', '#7d8592'],
  distract: ['#a64c43', '#c66c5d', '#a8749e', '#b6814c'],
};

export function productivityGroupOf(stage: ScreenStage): ProductivityGroup {
  if (stage === 'flow' || stage === 'create') return 'focus';
  if (stage === 'distract') return 'distract';
  return 'neutral';
}

const SOCIAL_DOMAINS = [
  'x.com',
  'twitter.com',
  'weibo.com',
  'reddit.com',
  'xiaohongshu.com',
  'zhihu.com',
  'discord.com',
  't.me',
  'wechat',
  'qq.com',
  'slack.com',
];

const ENTERTAINMENT_DOMAINS = [
  'bilibili.com',
  'live.bilibili.com',
  'youtube.com',
  'twitch.tv',
  'douyu.com',
  'huya.com',
  'douyin.com',
  'netflix.com',
  'pinterest.com',
  'tiktok.com',
  'iqiyi.com',
];

export function classifyDriftyCategory(s: SrSessionItem): {
  key: string;
  labelZh: string;
  labelEn: string;
  color: string;
} {
  const dom = (s.domain ?? '').toLowerCase();
  if (s.stage === 'flow') {
    return { key: 'deep', labelZh: '开发与学习', labelEn: 'Coding & Study', color: '#3b8075' };
  }
  if (s.stage === 'create') {
    return { key: 'create', labelZh: '创作与协作', labelEn: 'Creation', color: '#5f6ca8' };
  }
  if (s.stage === 'distract') {
    if (SOCIAL_DOMAINS.some((d) => dom.includes(d))) {
      return { key: 'social', labelZh: '社交媒体', labelEn: 'Social Media', color: '#a8749e' };
    }
    if (ENTERTAINMENT_DOMAINS.some((d) => dom.includes(d))) {
      return { key: 'entertainment', labelZh: '娱乐', labelEn: 'Entertainment', color: '#c66c5d' };
    }
    return { key: 'entertainment', labelZh: '娱乐', labelEn: 'Entertainment', color: '#c66c5d' };
  }
  if (SOCIAL_DOMAINS.some((d) => dom.includes(d))) {
    return { key: 'social', labelZh: '社交媒体', labelEn: 'Social Media', color: '#a8749e' };
  }
  return { key: 'utility', labelZh: '实用工具', labelEn: 'Utilities', color: '#7d8592' };
}

export function blockColorFor(
  s: SrSessionItem,
  colorMode: DriftyColorMode,
): { color: string; group: ProductivityGroup; cat: ReturnType<typeof classifyDriftyCategory> } {
  const group = productivityGroupOf(s.stage);
  const cat = classifyDriftyCategory(s);
  if (colorMode === 'productivity') {
    const color =
      group === 'focus'
        ? s.stage === 'flow'
          ? '#3d7d5e'
          : '#5a9677'
        : group === 'distract'
          ? '#c66c5d'
          : '#7e8694';
    return { color, group, cat };
  }
  return { color: cat.color, group, cat };
}

/**
 * 计算日历可见小时窗口：
 * - full 模式：返回全天 00..23 共 24 行
 * - compact 模式：围绕当日实际活跃记录（前后各留 1 小时余量，最少展示 6 小时），
 *   彻底裁掉凌晨与空闲大面积空白行；若当日暂无记录，则围绕当前时刻（或 09..18）展示合理视窗。
 */
export function computeVisibleHourRange(
  blocks: readonly Pick<DriftyMatrixBlock, 'hour'>[],
  scope: DriftyHourScope,
  isToday: boolean,
  nowHour: number,
  minSpanHours = 6,
): DriftyVisibleHours {
  if (scope === 'full') {
    return {
      startHour: 0,
      endHour: 23,
      hours: Array.from({ length: 24 }, (_, h) => h),
    };
  }

  let startHour: number;
  let endHour: number;

  if (blocks.length === 0) {
    if (isToday && nowHour >= 0 && nowHour <= 23) {
      startHour = Math.max(0, nowHour - 4);
      endHour = Math.min(23, startHour + Math.max(minSpanHours, 8) - 1);
      startHour = Math.max(0, endHour - Math.max(minSpanHours, 8) + 1);
    } else {
      startHour = 9;
      endHour = 18;
    }
  } else {
    let minH = 23;
    let maxH = 0;
    for (const b of blocks) {
      if (b.hour < minH) minH = b.hour;
      if (b.hour > maxH) maxH = b.hour;
    }
    if (isToday && nowHour >= 0 && nowHour <= 23) {
      if (nowHour > maxH && nowHour - maxH <= 2) maxH = nowHour;
      if (nowHour < minH && minH - nowHour <= 1) minH = nowHour;
    }
    startHour = Math.max(0, minH - 1);
    endHour = Math.min(23, maxH + 1);

    // 至少保留 minSpanHours 行，使矩阵与右侧活动卡有舒适视觉比例
    const span = endHour - startHour + 1;
    if (span < minSpanHours) {
      const deficit = minSpanHours - span;
      const padBefore = Math.floor(deficit / 2);
      const padAfter = deficit - padBefore;
      startHour = Math.max(0, startHour - padBefore);
      endHour = Math.min(23, endHour + padAfter);
      const afterSpan = endHour - startHour + 1;
      if (afterSpan < minSpanHours) {
        if (startHour === 0) endHour = Math.min(23, minSpanHours - 1);
        else startHour = Math.max(0, 23 - minSpanHours + 1);
      }
    }
  }

  const hours: number[] = [];
  for (let h = startHour; h <= endHour; h += 1) {
    hours.push(h);
  }
  return { startHour, endHour, hours };
}

/** 将会话精准切片至 24 小时行 × 60 分钟横轴二维块（跨整点自动拆分至下一行）。 */
export function sliceSessionsIntoHourRows(
  sessions: SrSessionItem[],
  dayStartMs: number,
  colorMode: DriftyColorMode,
): DriftyMatrixBlock[] {
  const out: DriftyMatrixBlock[] = [];
  const dayEndMs = dayStartMs + 24 * 3_600_000;

  for (const s of sessions) {
    if (s.stage === 'away') continue;
    const clampedStart = Math.max(dayStartMs, s.startMs);
    const clampedEnd = Math.min(dayEndMs, s.endMs);
    if (clampedEnd <= clampedStart) continue;

    const { color, group, cat } = blockColorFor(s, colorMode);
    let cursor = clampedStart;
    let sliceIdx = 0;

    while (cursor < clampedEnd) {
      const hourIdx = Math.min(23, Math.max(0, Math.floor((cursor - dayStartMs) / 3_600_000)));
      const hourStart = dayStartMs + hourIdx * 3_600_000;
      const hourEnd = hourStart + 3_600_000;
      const segEnd = Math.min(clampedEnd, hourEnd);
      const startMin = (cursor - hourStart) / 60_000;
      const endMin = (segEnd - hourStart) / 60_000;
      const leftPct = (startMin / 60) * 100;
      const widthPct = Math.max(0.6, ((endMin - startMin) / 60) * 100);

      out.push({
        id: `${s.id}-${hourIdx}-${sliceIdx}`,
        sessionId: s.id,
        hour: hourIdx,
        startMin,
        endMin,
        leftPct,
        widthPct: Math.min(100 - leftPct, widthPct),
        group,
        categoryKey: cat.key,
        categoryLabelZh: cat.labelZh,
        categoryLabelEn: cat.labelEn,
        color,
        session: s,
      });

      cursor = segEnd;
      sliceIdx += 1;
    }
  }

  return out;
}

interface InternalGroup {
  sessions: SrSessionItem[];
  startMs: number;
  endMs: number;
  durationMs: number;
  leadSession: SrSessionItem;
  leadKey: string;
}

function sessionIdentityKey(s: SrSessionItem): string {
  return s.domain ? `d:${s.domain.toLowerCase()}` : `a:${s.appId}`;
}

function sessionDisplayTitle(s: SrSessionItem): string {
  return (s.subwindowName || s.domain || s.manualNote || s.appName).trim() || s.appName;
}

function computeLeadSession(sessions: readonly SrSessionItem[]): {
  leadSession: SrSessionItem;
  leadKey: string;
} {
  const byKey = new Map<string, { total: number; best: SrSessionItem }>();
  for (const s of sessions) {
    const k = sessionIdentityKey(s);
    const cur = byKey.get(k);
    if (!cur) {
      byKey.set(k, { total: s.durationMs, best: s });
    } else {
      cur.total += s.durationMs;
      if (s.durationMs > cur.best.durationMs) cur.best = s;
    }
  }
  let topKey = sessionIdentityKey(sessions[0]!);
  let topBest = sessions[0]!;
  let topTotal = -1;
  for (const [k, entry] of byKey) {
    if (entry.total > topTotal) {
      topTotal = entry.total;
      topKey = k;
      topBest = entry.best;
    }
  }
  return { leadSession: topBest, leadKey: topKey };
}

function buildSubItems(
  sessions: readonly SrSessionItem[],
  colorMode: DriftyColorMode,
): DriftySubActivity[] {
  const map = new Map<string, DriftySubActivity>();
  for (const s of sessions) {
    const title = sessionDisplayTitle(s);
    const key = `${sessionIdentityKey(s)}::${title.toLowerCase()}`;
    const existing = map.get(key);
    if (existing) {
      existing.durationMs += s.durationMs;
      if (s.durationMs > existing.session.durationMs) {
        existing.session = s;
      }
    } else {
      const { color } = blockColorFor(s, colorMode);
      map.set(key, {
        key,
        appId: s.appId,
        title,
        appName: s.appName,
        durationMs: s.durationMs,
        iconRelPath: s.appIcon,
        appColor: s.appColor,
        color,
        session: s,
      });
    }
  }
  return Array.from(map.values()).sort((a, b) => b.durationMs - a.durationMs);
}

/**
 * 生成与二维矩阵时间轴精确对齐的「活动记录」卡片序列（移植自 Drifty weekCardBlocks.ts）：
 * 1. 相邻同应用/域名在 10 分钟内自动合并；
 * 2. 短于 3 分钟的碎片切换（如 22 秒 / 1 分钟切屏）若紧邻邻近活动（间隔 <= 2 分钟），
 *    自动折叠入邻近主活动并累计 +N 计数，杜绝满屏重复的 1 分钟碎条；
 * 3. 折叠后再次合并如今相邻的同应用段落，并保留全部 subItems 明细供悬浮与点击查看。
 */
export function buildAlignedActivityStrips(
  sessions: SrSessionItem[],
  dayStartMs: number,
  colorMode: DriftyColorMode,
): DriftyActivityStrip[] {
  const active = sessions
    .filter((s) => s.stage !== 'away' && s.durationMs >= MIN_SESSION_MS)
    .sort((a, b) => a.startMs - b.startMs);

  if (active.length === 0) return [];

  // Pass 1：相邻同应用/域名 + 同生产力分组在 10 分钟内合并
  const groups: InternalGroup[] = [];
  for (const s of active) {
    const key = sessionIdentityKey(s);
    const grp = productivityGroupOf(s.stage);
    const prev = groups[groups.length - 1];
    if (
      prev &&
      prev.leadKey === key &&
      productivityGroupOf(prev.leadSession.stage) === grp &&
      s.startMs - prev.endMs <= MERGE_SAME_GAP_MS
    ) {
      prev.sessions.push(s);
      prev.endMs = Math.max(prev.endMs, s.endMs);
      prev.durationMs += s.durationMs;
      if (s.durationMs > prev.leadSession.durationMs) {
        prev.leadSession = s;
      }
    } else {
      groups.push({
        sessions: [s],
        startMs: s.startMs,
        endMs: s.endMs,
        durationMs: s.durationMs,
        leadSession: s,
        leadKey: key,
      });
    }
  }

  // Pass 2（Drifty weekCardBlocks.ts）：紧邻的 <3 分钟短片段折叠进相邻主活动（优先同应用，其次更长邻居）
  const isShort = (g: InternalGroup) => g.durationMs < SHORT_FRAGMENT_MS;
  const touches = (a: InternalGroup, b: InternalGroup) => b.startMs - a.endMs <= TOUCH_GAP_MS;

  let pos = 0;
  while (pos < groups.length) {
    const current = groups[pos]!;
    if (!isShort(current)) {
      pos += 1;
      continue;
    }
    const prev = pos > 0 && touches(groups[pos - 1]!, current) ? groups[pos - 1]! : null;
    const next = pos + 1 < groups.length && touches(current, groups[pos + 1]!) ? groups[pos + 1]! : null;

    let target: InternalGroup | null = null;
    if (prev && next) {
      const samePrev = prev.leadKey === current.leadKey;
      const sameNext = next.leadKey === current.leadKey;
      if (samePrev !== sameNext) {
        target = samePrev ? prev : next;
      } else {
        target = next.durationMs > prev.durationMs ? next : prev;
      }
    } else {
      target = prev ?? next;
    }

    if (!target) {
      // 孤立片段：超过 1 分钟或全天唯一一段时保留，极短噪音跳过
      if (current.durationMs >= LONE_MIN_DURATION_MS || groups.length === 1) {
        pos += 1;
      } else {
        groups.splice(pos, 1);
      }
      continue;
    }

    groups.splice(pos, 1);
    target.sessions.push(...current.sessions);
    target.sessions.sort((a, b) => a.startMs - b.startMs);
    target.startMs = Math.min(target.startMs, current.startMs);
    target.endMs = Math.max(target.endMs, current.endMs);
    target.durationMs += current.durationMs;
    const recomputed = computeLeadSession(target.sessions);
    target.leadSession = recomputed.leadSession;
    target.leadKey = recomputed.leadKey;
    if (target === prev) {
      pos = Math.max(0, pos - 1);
    }
  }

  // Pass 3：折叠掉中间短切换后，若前后变为同一应用且间隔 <= 10 分钟，二次合并
  for (let i = 1; i < groups.length; ) {
    const before = groups[i - 1]!;
    const after = groups[i]!;
    if (
      before.leadKey === after.leadKey &&
      productivityGroupOf(before.leadSession.stage) === productivityGroupOf(after.leadSession.stage) &&
      after.startMs - before.endMs <= MERGE_SAME_GAP_MS
    ) {
      before.sessions.push(...after.sessions);
      before.sessions.sort((a, b) => a.startMs - b.startMs);
      before.endMs = Math.max(before.endMs, after.endMs);
      before.durationMs += after.durationMs;
      const recomputed = computeLeadSession(before.sessions);
      before.leadSession = recomputed.leadSession;
      before.leadKey = recomputed.leadKey;
      groups.splice(i, 1);
    } else {
      i += 1;
    }
  }

  // 转换为最终 DriftyActivityStrip
  const dayEndMs = dayStartMs + 24 * 3_600_000;
  return groups.map((g) => {
    const lead = g.leadSession;
    const { color, group, cat } = blockColorFor(lead, colorMode);
    const subItems = buildSubItems(g.sessions, colorMode);
    const clampedStart = Math.max(dayStartMs, g.startMs);
    const clampedEnd = Math.min(dayEndMs, Math.max(clampedStart + 60_000, g.endMs));
    const startHourFloat = (clampedStart - dayStartMs) / 3_600_000;
    const endHourFloat = (clampedEnd - dayStartMs) / 3_600_000;
    const distinctOtherCount = Math.max(0, subItems.length - 1);

    return {
      id: `strip-${g.sessions[0]!.id}`,
      sessionIds: g.sessions.map((s) => s.id),
      primarySession: lead,
      startHourFloat,
      endHourFloat,
      startMs: g.startMs,
      endMs: g.endMs,
      durationMs: g.durationMs,
      title: sessionDisplayTitle(lead),
      group,
      categoryKey: cat.key,
      categoryLabelZh: cat.labelZh,
      categoryLabelEn: cat.labelEn,
      color,
      iconRelPath: lead.appIcon,
      appColor: lead.appColor,
      foldedCount: distinctOtherCount,
      subItems,
    };
  });
}

function mergeSubItems(strips: readonly DriftyActivityStrip[]): DriftySubActivity[] {
  const map = new Map<string, DriftySubActivity>();
  for (const strip of strips) {
    for (const item of strip.subItems) {
      const cur = map.get(item.key);
      if (cur) {
        cur.durationMs += item.durationMs;
      } else {
        map.set(item.key, { ...item });
      }
    }
  }
  return Array.from(map.values()).sort((a, b) => b.durationMs - a.durationMs);
}

/**
 * 移植自 Drifty yourDayLaneNotes.tsx (`laneCardPlaces` + `laneShortRuns`)：
 * - 每张活动卡严格锚定于左侧时间矩阵对应起止时间，高度与时长成比例；
 * - 较短活动在下方留白充足时自动撑开至单行舒适高度 (`DRIFTY_LANE_MIN_CARD_PX`)，
 *   或向下方高卡借位（通过 `contentOffset` 让位文字，零遮挡、零向下瀑布漂移）；
 * - 低缩放下若连续多张短卡均不足单行高度，自动聚合为一张 `+N` 连续摘要卡。
 */
export function layoutLaneCards(
  strips: readonly DriftyActivityStrip[],
  visibleHours: DriftyVisibleHours,
  rowHeight: number,
  minCardPx = DRIFTY_LANE_MIN_CARD_PX,
): DriftyPlacedLaneCard[] {
  const hourCount = visibleHours.hours.length;
  const gridHeight = hourCount * rowHeight;
  if (strips.length === 0 || gridHeight <= 0) return [];

  const viewStart = visibleHours.startHour;
  const viewEnd = visibleHours.endHour + 1;

  // 只取与可见小时窗有交集的卡片，并按起始时间排序
  const visible = strips
    .filter((s) => s.endHourFloat > viewStart && s.startHourFloat < viewEnd)
    .sort((a, b) => a.startHourFloat - b.startHourFloat);

  if (visible.length === 0) return [];

  const toY = (hourFloat: number) =>
    Math.max(0, Math.min(gridHeight, (hourFloat - viewStart) * rowHeight));

  const GAP_PX = 3;
  const rawTops = visible.map((s) => toY(s.startHourFloat));
  const rawBottoms = visible.map((s, idx) => {
    const natural = toY(s.endHourFloat);
    const nextTop = idx + 1 < visible.length ? rawTops[idx + 1]! - GAP_PX : gridHeight;
    return Math.max(rawTops[idx]!, Math.min(natural, Math.max(rawTops[idx]!, nextTop)));
  });

  // Step 1: Drifty laneCardPlaces — 优先用下方空隙撑开短卡
  interface PlaceDraft {
    strip: DriftyActivityStrip;
    top: number;
    height: number;
    contentOffset: number;
    borrowing: boolean;
  }

  const drafts: PlaceDraft[] = visible.map((strip, idx) => {
    const top = rawTops[idx]!;
    const exact = Math.max(2, rawBottoms[idx]! - top);
    if (exact >= minCardPx) {
      return { strip, top, height: exact, contentOffset: 0, borrowing: false };
    }
    const nextLimit = idx + 1 < visible.length ? rawTops[idx + 1]! - GAP_PX : gridHeight;
    if (nextLimit - top >= minCardPx) {
      return { strip, top, height: minCardPx, contentOffset: 0, borrowing: false };
    }
    return { strip, top, height: exact, contentOffset: 0, borrowing: false };
  });

  // Step 2: Drifty Option B — 若短卡紧贴下一张高卡，从下一张高卡顶部借位
  for (let i = 0; i + 1 < drafts.length; i += 1) {
    const card = drafts[i]!;
    const next = drafts[i + 1]!;
    if (card.height >= minCardPx || next.height < minCardPx) continue;
    const need = minCardPx + GAP_PX - (next.top - card.top);
    if (need <= 0) continue;
    if (next.height - next.contentOffset - need < minCardPx) continue;
    card.height = minCardPx;
    card.borrowing = true;
    next.contentOffset += need;
  }

  // Step 3: Drifty laneShortRuns — 将紧邻且仍不足单行高度的短卡聚合为单张 +N 连续摘要卡
  const out: DriftyPlacedLaneCard[] = [];
  let runBuf: PlaceDraft[] = [];

  const flushRun = () => {
    if (runBuf.length === 0) return;
    if (runBuf.length === 1) {
      const only = runBuf[0]!;
      const available = Math.max(minCardPx, only.height);
      const top = Math.min(only.top, Math.max(0, gridHeight - available));
      out.push({
        id: only.strip.id,
        strip: only.strip,
        strips: [only.strip],
        top,
        height: Math.min(available, Math.max(20, gridHeight - top)),
        contentOffset: only.contentOffset,
        borrowing: only.borrowing,
        isRun: false,
        foldedCount: only.strip.foldedCount,
        totalDurationMs: only.strip.durationMs,
        sessionIds: only.strip.sessionIds,
        subItems: only.strip.subItems,
      });
    } else {
      const first = runBuf[0]!;
      const last = runBuf[runBuf.length - 1]!;
      const runStrips = runBuf.map((d) => d.strip);
      const toneTotals = new Map<string, number>();
      for (const st of runStrips) {
        toneTotals.set(st.color, (toneTotals.get(st.color) ?? 0) + st.durationMs);
      }
      const dominantColor = [...toneTotals.entries()].sort((a, b) => b[1] - a[1])[0]![0];
      const lead = runStrips
        .filter((st) => st.color === dominantColor)
        .sort((a, b) => b.durationMs - a.durationMs)[0]!;
      const spanHeight = Math.max(minCardPx, last.top + last.height - first.top);
      const top = Math.min(first.top, Math.max(0, gridHeight - spanHeight));
      const mergedSub = mergeSubItems(runStrips);
      const totalDurationMs = runStrips.reduce((sum, st) => sum + st.durationMs, 0);
      out.push({
        id: `run:${first.strip.id}`,
        strip: lead,
        strips: runStrips,
        top,
        height: Math.min(spanHeight, Math.max(minCardPx, gridHeight - top)),
        contentOffset: 0,
        borrowing: false,
        isRun: true,
        foldedCount: Math.max(1, mergedSub.length - 1),
        totalDurationMs,
        sessionIds: Array.from(new Set(runStrips.flatMap((st) => st.sessionIds))),
        subItems: mergedSub,
      });
    }
    runBuf = [];
  };

  for (const draft of drafts) {
    const tooThin = draft.height - draft.contentOffset < minCardPx;
    if (!tooThin) {
      flushRun();
      out.push({
        id: draft.strip.id,
        strip: draft.strip,
        strips: [draft.strip],
        top: draft.top,
        height: draft.height,
        contentOffset: draft.contentOffset,
        borrowing: draft.borrowing,
        isRun: false,
        foldedCount: draft.strip.foldedCount,
        totalDurationMs: draft.strip.durationMs,
        sessionIds: draft.strip.sessionIds,
        subItems: draft.strip.subItems,
      });
      continue;
    }

    const prev = runBuf[runBuf.length - 1];
    if (prev && draft.top - (prev.top + prev.height) > 10) {
      flushRun();
    }
    runBuf.push(draft);
  }
  flushRun();

  // 最终防重叠微调：仅针对因极低缩放回退到 minCardPx 的非借位卡确保不互相盖字
  out.sort((a, b) => a.top - b.top);
  for (let i = 1; i < out.length; i += 1) {
    const prev = out[i - 1]!;
    const cur = out[i]!;
    if (prev.borrowing) continue;
    const minNextTop = prev.top + prev.height + GAP_PX;
    if (cur.top < minNextTop) {
      cur.top = minNextTop;
    }
  }

  return out;
}

/** 聚合右侧「明细」面板所需的生产力圆环、类别堆叠条、2×2 指标格及应用/域名榜单。 */
export function computeCalendarMetrics(
  data: DayOverview | undefined,
  filteredSessions: SrSessionItem[],
  strips: DriftyActivityStrip[],
): DriftyInspectorMetrics {
  let focusMs = 0;
  let neutralMs = 0;
  let distractMs = 0;
  let minStart = Infinity;
  let maxEnd = -Infinity;

  const catMap = new Map<string, DriftyCategoryStat>();
  const appMap = new Map<string, DriftyAppUsageStat>();

  const active = filteredSessions
    .filter((s) => s.stage !== 'away')
    .sort((a, b) => a.startMs - b.startMs);

  // 计算最长连续专注段（合并间隔 <= 2 分钟的专注块）
  let longestFocusMs = 0;
  let curFocusStart = 0;
  let curFocusEnd = 0;

  for (const s of active) {
    const dur = Math.max(0, s.durationMs);
    const grp = productivityGroupOf(s.stage);
    if (grp === 'focus') {
      focusMs += dur;
      if (curFocusEnd > 0 && s.startMs - curFocusEnd <= 120_000) {
        curFocusEnd = Math.max(curFocusEnd, s.endMs);
      } else {
        curFocusStart = s.startMs;
        curFocusEnd = s.endMs;
      }
      longestFocusMs = Math.max(longestFocusMs, curFocusEnd - curFocusStart);
    } else {
      if (grp === 'distract') distractMs += dur;
      else neutralMs += dur;
      curFocusStart = 0;
      curFocusEnd = 0;
    }

    if (s.startMs < minStart) minStart = s.startMs;
    if (s.endMs > maxEnd) maxEnd = s.endMs;

    const cat = classifyDriftyCategory(s);
    const existingCat = catMap.get(cat.key) ?? {
      key: cat.key,
      labelZh: cat.labelZh,
      labelEn: cat.labelEn,
      color: cat.color,
      durationMs: 0,
    };
    existingCat.durationMs += dur;
    catMap.set(cat.key, existingCat);

    // 与 Drifty 一致：浏览器按域名展示（如 live.bilibili.com），桌面软件按应用名展示
    const appKey = s.domain ? `d:${s.domain.toLowerCase()}` : `a:${s.appId}`;
    const appLabel = s.domain || s.appName;
    const existingApp = appMap.get(appKey) ?? {
      key: appKey,
      appId: s.appId,
      label: appLabel,
      iconRelPath: s.appIcon,
      fallbackColor: s.appColor,
      durationMs: 0,
    };
    existingApp.durationMs += dur;
    appMap.set(appKey, existingApp);
  }

  const recordedMs = focusMs + neutralMs + distractMs;
  const focusPct = recordedMs > 0 ? Math.round((focusMs / recordedMs) * 100) : 0;
  const activeSpanHours =
    Number.isFinite(minStart) && Number.isFinite(maxEnd) && maxEnd > minStart
      ? Math.max(1, Math.round((maxEnd - minStart) / 3_600_000))
      : 0;
  const activityCount = strips.length;
  const avgActivityMs =
    activityCount > 0 ? Math.round(strips.reduce((acc, x) => acc + x.durationMs, 0) / activityCount) : 0;

  return {
    recordedMs,
    focusMs,
    neutralMs,
    distractMs,
    focusPct,
    activeSpanHours,
    longestFocusMs: Math.max(
      longestFocusMs,
      focusMs > 0 ? (data?.deepStreakMs ?? 0) : 0,
    ),
    activityCount,
    avgActivityMs,
    categories: Array.from(catMap.values()).sort((a, b) => b.durationMs - a.durationMs),
    apps: Array.from(appMap.values())
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, 12),
  };
}
