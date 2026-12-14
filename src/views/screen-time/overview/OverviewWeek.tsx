// 总览 · 周视图（Dayflow 5 卡每周回顾全景架构）：
// - Row 1：左 2×2 核心指标格 + 中 7 日 4 色堆叠柱趋势（含上周日均虚线） + 右周时间结构圆环 & 应用周环比
// - Row 2（非对称 1.15fr 1fr）：左双卡（专注-分心双极热力图 + 每日作息分布条） × 右高卡（按分类嵌套 Treemap，点击进应用详情）
// - Row 3（0.92fr 1.28fr）：左交互式应用跳转网络图（悬停高亮链路 + 真实图标） × 右 3 级全景桑基图（悬停高亮上下游链路）
// - Row 4：周 24h 时段节律（自动标出黄金心流窗） × 本周分心链路复盘

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowRight, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { assetUrl } from '@/lib/platform';
import { useSettings } from '@/lib/settings';
import type { AppNetworkEdge, AppNetworkNode, SankeyLink, ScreenStage, WeekCategoryApp } from '@/lib/types';
import { AnimatedValue } from '@/ui/controls';

import {
  fallbackColorForName,
  formatDuration,
  formatDurationLong,
  formatSignedDeltaMs,
} from '../format';
import { useScreenTime } from '../useScreenTimeState';
import { AppCapsuleRingCard } from './AppCapsuleRingCard';
import { AppToyboxFooter, type ToyboxAppItem } from './AppToyboxFooter';
import {
  allocateColumnHeights,
  buildDayChronoRuns,
  squarifyLayout,
  truncateSvgLabel,
} from './dayflowLayout';

/** Dayflow 每周回顾柔彩分类色盘（贴合 Dayflow 薰衣草紫 / 薄荷绿 / 天空蓝 / 暖珊瑚橙，并兼容深色模式）。 */
const DAYFLOW_STAGE_PALETTE: Record<
  ScreenStage,
  { border: string; tint: string; bar: string; text: string }
> = {
  flow: {
    border: 'var(--st-df-flow-bd)',
    tint: 'var(--st-df-flow-bg)',
    bar: '#a78bfa',
    text: 'var(--st-df-flow-ink)',
  },
  create: {
    border: 'var(--st-df-create-bd)',
    tint: 'var(--st-df-create-bg)',
    bar: '#34d399',
    text: 'var(--st-df-create-ink)',
  },
  browse: {
    border: 'var(--st-df-browse-bd)',
    tint: 'var(--st-df-browse-bg)',
    bar: '#60a5fa',
    text: 'var(--st-df-browse-ink)',
  },
  distract: {
    border: 'var(--st-df-distract-bd)',
    tint: 'var(--st-df-distract-bg)',
    bar: '#fb8569',
    text: 'var(--st-df-distract-ink)',
  },
  away: {
    border: 'var(--st-line-strong)',
    tint: 'var(--st-card-subtle)',
    bar: '#9ca3af',
    text: 'var(--st-ink-3)',
  },
};

/** 合并全周所有分类里的 Top N 应用并按 appId 去重汇总（跨多阶段出现的应用合并时长与环比，取主导阶段，P3-01）。 */
export function aggregateTopWeekApps(
  treemap: ReadonlyArray<{ stage: ScreenStage; apps: readonly WeekCategoryApp[] }> | undefined,
  limit = 5,
): Array<WeekCategoryApp & { stage: ScreenStage }> {
  const byApp = new Map<
    number,
    { app: WeekCategoryApp; stage: ScreenStage; bestStageMs: number }
  >();
  for (const grp of treemap ?? []) {
    for (const app of grp.apps) {
      const existing = byApp.get(app.appId);
      if (!existing) {
        byApp.set(app.appId, {
          app: { ...app },
          stage: grp.stage,
          bestStageMs: app.durationMs,
        });
      } else {
        existing.app.durationMs += app.durationMs;
        existing.app.deltaMs += app.deltaMs;
        if (app.durationMs > existing.bestStageMs) {
          existing.bestStageMs = app.durationMs;
          existing.stage = grp.stage;
        }
      }
    }
  }
  return Array.from(byApp.values())
    .map(({ app, stage }) => ({ ...app, stage }))
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, limit);
}

/** 构造可复算的三级桑基图数据模型：
 * - 左总柱、中分期、右应用严格统一基于实际绘制集合 `topLinks` 归一；
 * - 分母 `baseTotalMs` 采用后端未截断同口径 `sankeyTotalMs`（回退 `weekTotalMs`），绝不用 `Math.max` 掩盖越界，
 *   完整覆盖判定基于原始数值 `topLinks.length === links.length && drawnTotalMs === baseTotalMs`（B8 / P3-01）。 */
export function buildSankeyModel(
  links: readonly SankeyLink[],
  baseTotalMs: number,
  maxApps = 7,
): {
  topLinks: SankeyLink[];
  drawnTotalMs: number;
  baseTotalMs: number;
  coveragePct: number;
  isFullCoverage: boolean;
  activeStages: ScreenStage[];
  stageSums: Map<ScreenStage, number>;
} {
  const topLinks = links.slice(0, maxApps);
  const stages: ScreenStage[] = ['flow', 'create', 'browse', 'distract'];
  const stageSums = new Map<ScreenStage, number>();
  let drawnTotalMs = 0;
  for (const l of topLinks) {
    if (l.durationMs <= 0) continue;
    drawnTotalMs += l.durationMs;
    stageSums.set(l.stage, (stageSums.get(l.stage) ?? 0) + l.durationMs);
  }
  const activeStages = stages.filter((s) => (stageSums.get(s) ?? 0) > 0);
  const denom = baseTotalMs > 0 ? baseTotalMs : drawnTotalMs;
  const coveragePct = denom > 0 && drawnTotalMs > 0 ? Math.round((drawnTotalMs / denom) * 100) : 0;
  const isFullCoverage =
    topLinks.length === links.length && drawnTotalMs > 0 && drawnTotalMs === denom;
  return {
    topLinks,
    drawnTotalMs,
    baseTotalMs: denom,
    coveragePct,
    isFullCoverage,
    activeStages,
    stageSums,
  };
}

export function OverviewWeek({
  onSelectApp,
}: {
  onSelectApp?: (appId: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const settings = useSettings();
  const focusGoalMs = (settings?.screenRecord?.dailyFocusGoalMins ?? 240) * 60_000;

  const [hoveredHeat, setHoveredHeat] = useState<{
    dayKey: string;
    dayLabel: string;
    hour: number;
    activeMs: number;
    focusMs: number;
    distractMs: number;
  } | null>(null);
  const [hoveredTrendDay, setHoveredTrendDay] = useState<string | null>(null);
  const [showColdSkeleton, setShowColdSkeleton] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ['sr-week', st.dayKey],
    queryFn: () => screenRecord.weekOverview(st.dayKey),
    placeholderData: keepPreviousData,
  });

  const toyboxApps = useMemo<ToyboxAppItem[]>(() => {
    if (!data) return [];
    const map = new Map<number, ToyboxAppItem>();
    for (const grp of data.treemap) {
      for (const app of grp.apps) {
        if (app.durationMs <= 0) continue;
        const prev = map.get(app.appId);
        if (!prev) {
          map.set(app.appId, {
            appId: app.appId,
            name: app.displayName,
            iconRelPath: app.iconRelPath,
            dominantColor: app.dominantColor,
            stage: grp.stage,
            durationMs: app.durationMs,
          });
        } else {
          prev.durationMs += app.durationMs;
        }
      }
    }
    for (const n of data.networkNodes) {
      if (n.durationMs <= 0 || map.has(n.appId)) continue;
      map.set(n.appId, {
        appId: n.appId,
        name: n.displayName,
        iconRelPath: n.iconRelPath,
        dominantColor: n.dominantColor,
        stage: n.stage,
        durationMs: n.durationMs,
      });
    }
    return Array.from(map.values());
  }, [data]);

  useEffect(() => {
    if (!isLoading || data) {
      setShowColdSkeleton(false);
      return;
    }
    const timer = window.setTimeout(() => setShowColdSkeleton(true), 150);
    return () => window.clearTimeout(timer);
  }, [isLoading, data]);

  // 汇总 24h 周时段节律与「黄金心流窗」（连续 2 小时最高专注）
  const rhythm = useMemo(() => {
    const hours = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      focusMs: 0,
      distractMs: 0,
      otherMs: 0,
      activeMs: 0,
    }));
    for (const c of data?.heatmap ?? []) {
      const slot = hours[c.hour];
      if (!slot) continue;
      slot.focusMs += c.focusMs;
      slot.distractMs += c.distractMs;
      slot.otherMs += Math.max(0, c.activeMs - c.focusMs - c.distractMs);
      slot.activeMs += c.activeMs;
    }
    let bestStart = -1;
    let bestFocus = 0;
    for (let h = 0; h < 23; h += 1) {
      const sum = hours[h]!.focusMs + hours[h + 1]!.focusMs;
      if (sum > bestFocus) {
        bestFocus = sum;
        bestStart = h;
      }
    }
    const maxHourMs = Math.max(1, ...hours.map((x) => x.activeMs));
    return {
      hours,
      maxHourMs,
      goldenStart: bestFocus > 0 ? bestStart : null,
      goldenFocusMs: bestFocus,
    };
  }, [data?.heatmap]);

  // 优先使用后端截断前全量累计的周榜（含精确跨分期合并与环比，B8 / P3-01）；旧快照回退前端聚合
  const topWeekApps = useMemo(() => {
    if (data?.topApps && data.topApps.length > 0) {
      return data.topApps.slice(0, 5);
    }
    return aggregateTopWeekApps(data?.treemap, 5);
  }, [data?.topApps, data?.treemap]);

  // 工作日 vs 周末均值 + 峰值日 + 周三环达标天数
  const weekHighlights = useMemo(() => {
    const days = data?.days ?? [];
    let closedRings = 0;
    let wkSum = 0;
    let wkCnt = 0;
    let weSum = 0;
    let weCnt = 0;
    let peakDay: (typeof days)[number] | null = null;

    for (const d of days) {
      const fMs = d.totals.flowMs + d.totals.createMs;
      if (fMs >= focusGoalMs) closedRings += 1;
      if (!peakDay || d.totals.activeMs > peakDay.totals.activeMs) peakDay = d;
      if (d.totals.activeMs > 0) {
        if (d.weekday >= 5) {
          weSum += d.totals.activeMs;
          weCnt += 1;
        } else {
          wkSum += d.totals.activeMs;
          wkCnt += 1;
        }
      }
    }
    return {
      closedRings,
      weekdayAvg: wkCnt > 0 ? Math.round(wkSum / wkCnt) : 0,
      weekendAvg: weCnt > 0 ? Math.round(weSum / weCnt) : 0,
      peakDay,
    };
  }, [data?.days, focusGoalMs]);

  // 分心拉出链路汇总（来自 networkEdges.isDrift）
  const driftPaths = useMemo(() => {
    const nodesById = new Map<number, AppNetworkNode>();
    for (const n of data?.networkNodes ?? []) nodesById.set(n.appId, n);
    return (data?.networkEdges ?? [])
      .filter((e) => e.isDrift)
      .sort((a, b) => b.count - a.count)
      .slice(0, 5)
      .map((e) => ({
        edge: e,
        from: nodesById.get(e.sourceId),
        to: nodesById.get(e.targetId),
      }))
      .filter((x): x is { edge: AppNetworkEdge; from: AppNetworkNode; to: AppNetworkNode } => Boolean(x.from && x.to));
  }, [data?.networkNodes, data?.networkEdges]);

  if (isLoading && !data) {
    if (!showColdSkeleton) return null;
    return (
      <div className="st-skel-stack" aria-busy="true">
        <div className="st-day-hero-grid">
          <div className="st-card st-skel-card" style={{ height: 196 }} />
          <div className="st-card st-skel-card" style={{ height: 196 }} />
        </div>
        <div className="st-card st-skel-card" style={{ height: 280 }} />
      </div>
    );
  }

  if (!data || data.totals.activeMs === 0) {
    return (
      <div className="st-card st-empty">
        <h3 className="st-empty__title">{t('screenTime.overview.noWeekData')}</h3>
      </div>
    );
  }

  const weekDelta = data.totals.activeMs - data.prevActiveMs;
  const focusDeltaPts = Math.round(data.focusPct - data.prevFocusPct);
  const maxDayMs = Math.max(1, ...data.days.map((d) => d.totals.activeMs), data.prevActiveMs / 7);
  const prevDailyAvgPct = Math.min(95, Math.round((data.prevActiveMs / 7 / maxDayMs) * 100));

  const heatDays = Array.from(new Set(data.heatmap.map((c) => c.dayKey)));
  const heatHours = Array.from(new Set(data.heatmap.map((c) => c.hour))).sort((a, b) => a - b);
  const trendHoverObj = hoveredTrendDay ? data.days.find((d) => d.dayKey === hoveredTrendDay) ?? null : null;
  const maxDriftCount = Math.max(1, ...driftPaths.map((x) => x.edge.count));

  const formatWeekdayShort = (dayKey: string) => {
    const [y, m, d] = dayKey.split('-').map(Number);
    const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
    return dt.toLocaleDateString(i18n.language, { weekday: 'short' });
  };

  return (
    <>
      {/* Row 1: 周度 3 列 Bento 核心概览（左 2×2 + 中 7日堆叠柱趋势 + 右周结构圆环与环比 Top 5） */}
      <section className="st-day-bento">
        {/* 左 2×2 KPI */}
        <div className="st-kpi-grid">
          <article className="st-kpi-tile">
            <span className="st-kpi-tile__label">{isZh ? '近 7 日使用' : 'Last 7 Days'}</span>
            <span className="st-kpi-tile__val cn-numeric">
              <AnimatedValue value={formatDurationLong(data.totals.activeMs, i18n.language)} variant="pop" />
            </span>
            <span className={`st-delta-chip cn-numeric${weekDelta < 0 ? ' is-down' : ''}`}>
              {formatSignedDeltaMs(weekDelta)} {t('screenTime.overview.vsLastWeek')}
            </span>
          </article>

          <article className="st-kpi-tile">
            <span className="st-kpi-tile__label">{isZh ? '达标天数' : 'Goals Met'}</span>
            <span className="st-kpi-tile__val cn-numeric" style={{ color: 'var(--st-flow)' }}>
              <AnimatedValue value={`${weekHighlights.closedRings} / 7`} variant="pop" />
            </span>
            <span className="st-kpi-tile__sub cn-numeric">
              {t('screenTime.overview.focusRatio')} {Math.round(data.focusPct)}%
              {focusDeltaPts !== 0 ? ` (${focusDeltaPts > 0 ? '+' : ''}${focusDeltaPts}%)` : ''}
            </span>
          </article>

          <article className="st-kpi-tile">
            <span className="st-kpi-tile__label">{isZh ? '工作日 / 周末日均' : 'Weekday / Weekend'}</span>
            <span className="st-kpi-tile__val cn-numeric" style={{ fontSize: 17 }}>
              {formatDuration(weekHighlights.weekdayAvg)}{' '}
              <span style={{ color: 'var(--st-ink-3)', fontWeight: 500 }}>/</span>{' '}
              {formatDuration(weekHighlights.weekendAvg)}
            </span>
            <span className="st-kpi-tile__sub cn-numeric">
              {t('screenTime.overview.monthActiveDays')} {data.activeDays}/7
            </span>
          </article>

          <article
            className="st-kpi-tile"
            style={weekHighlights.peakDay ? { cursor: 'pointer' } : undefined}
            onClick={() => {
              if (weekHighlights.peakDay) {
                st.setDayKey(weekHighlights.peakDay.dayKey);
                st.setPeriod('day');
              }
            }}
          >
            <span className="st-kpi-tile__label">{isZh ? '最高单日' : 'Peak Day'}</span>
            <span className="st-kpi-tile__val cn-numeric">
              {weekHighlights.peakDay ? formatDuration(weekHighlights.peakDay.totals.activeMs) : '—'}
            </span>
            <span className="st-kpi-tile__sub cn-numeric">
              {weekHighlights.peakDay
                ? `${formatWeekdayShort(weekHighlights.peakDay.dayKey)} · ${weekHighlights.peakDay.dayKey.slice(5)}`
                : '—'}
            </span>
          </article>
        </div>

        {/* 中 Hero：7 日 4 色堆叠柱趋势 + 上周日均参考虚线 */}
        <article className="st-card">
          <div className="st-card__head">
            <h3 className="st-card__title">{isZh ? '近 7 日趋势' : 'Rolling 7-Day Trend'}</h3>
            <span className="st-card__meta cn-numeric">
              {trendHoverObj
                ? `${trendHoverObj.dayKey.slice(5)} · ${formatDuration(trendHoverObj.totals.activeMs)} (${Math.round(trendHoverObj.focusPct)}%)`
                : `${isZh ? '滚动 7 天 · ' : 'Rolling 7d · '}${data.startDay.slice(5)} – ${data.endDay.slice(5)}`}
            </span>
          </div>

          <div
            className="st-week-trend-stage"
            onMouseLeave={() => setHoveredTrendDay(null)}
          >
            {data.prevActiveMs > 0 && (
              <div className="st-rhythm-avg" style={{ bottom: `${prevDailyAvgPct}%` }}>
                <span>{isZh ? '前 7 日均' : 'prev 7d avg'}</span>
              </div>
            )}
            <div className="st-week-trend-cols">
              {data.days.map((d) => {
                const fPct = (d.totals.flowMs / maxDayMs) * 100;
                const cPct = (d.totals.createMs / maxDayMs) * 100;
                const bPct = (d.totals.browseMs / maxDayMs) * 100;
                const xPct = (d.totals.distractMs / maxDayMs) * 100;
                const isHover = hoveredTrendDay === d.dayKey;
                const closed = d.totals.flowMs + d.totals.createMs >= focusGoalMs;
                return (
                  <button
                    key={d.dayKey}
                    type="button"
                    className={`st-week-trend-col${isHover ? ' is-hover' : ''}`}
                    onMouseEnter={() => setHoveredTrendDay(d.dayKey)}
                    onClick={() => {
                      st.setDayKey(d.dayKey);
                      st.setPeriod('day');
                    }}
                  >
                    <div className="st-week-trend-barwrap">
                      {d.totals.activeMs === 0 ? (
                        <span className="st-rhythm-empty-tick" style={{ width: '65%' }} />
                      ) : (
                        <div className="st-week-trend-stack">
                          {xPct > 0 && (
                            <span style={{ height: `${Math.max(2, xPct)}%`, background: 'var(--st-distract)' }} />
                          )}
                          {bPct > 0 && (
                            <span style={{ height: `${Math.max(2, bPct)}%`, background: 'var(--st-browse)' }} />
                          )}
                          {cPct > 0 && (
                            <span style={{ height: `${Math.max(2, cPct)}%`, background: 'var(--st-create)' }} />
                          )}
                          {fPct > 0 && (
                            <span style={{ height: `${Math.max(2, fPct)}%`, background: 'var(--st-flow)' }} />
                          )}
                        </div>
                      )}
                    </div>
                    <span className="st-week-trend-day">
                      {formatWeekdayShort(d.dayKey)}
                      {closed && <i className="st-goal-dot" aria-hidden="true" />}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </article>

        {/* 右卡：周 4 分期圆环结构 + 本周 Top 应用环比 */}
        <article className="st-card">
          <div className="st-card__head">
            <h3 className="st-card__title">{isZh ? '时间构成' : 'Breakdown'}</h3>
            <span className="st-card__meta cn-numeric">{Math.round(data.focusPct)}%</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <StageDonut
              flowMs={data.totals.flowMs}
              createMs={data.totals.createMs}
              browseMs={data.totals.browseMs}
              distractMs={data.totals.distractMs}
              centerLabel={`${Math.round(data.focusPct)}%`}
            />
            <div className="st-stage-legend" style={{ flex: 1, marginTop: 0 }}>
              <MiniLegend color="var(--st-flow)" label={t('screenTime.stages.flow')} value={formatDuration(data.totals.flowMs)} />
              <MiniLegend color="var(--st-create)" label={t('screenTime.stages.create')} value={formatDuration(data.totals.createMs)} />
              <MiniLegend color="var(--st-browse)" label={t('screenTime.stages.browse')} value={formatDuration(data.totals.browseMs)} />
              <MiniLegend color="var(--st-distract)" label={t('screenTime.stages.distract')} value={formatDuration(data.totals.distractMs)} />
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 5, paddingTop: 4, borderTop: '0.5px solid var(--st-line)' }}>
            {topWeekApps.slice(0, 4).map((app) => {
              const iconSrc = assetUrl(app.iconRelPath);
              return (
                <button
                  key={app.appId}
                  type="button"
                  className="st-week-app-wow"
                  onClick={() => onSelectApp?.(app.appId)}
                >
                  <span
                    className="st-vtl__app-ico"
                    style={{
                      width: 17,
                      height: 17,
                      background: iconSrc ? 'transparent' : app.dominantColor || fallbackColorForName(app.displayName),
                    }}
                  >
                    {iconSrc ? <img src={iconSrc} alt="" decoding="async" /> : app.displayName.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="cn-truncate st-sensitive" style={{ flex: 1, textAlign: 'left' }}>
                    {app.displayName}
                  </span>
                  <strong className="cn-numeric" style={{ fontSize: 11.5 }}>
                    {formatDuration(app.durationMs)}
                  </strong>
                  <span
                    className="cn-numeric"
                    style={{
                      fontSize: 10.5,
                      minWidth: 42,
                      textAlign: 'right',
                      color: app.deltaMs >= 0 ? 'var(--st-good)' : 'var(--st-distract)',
                    }}
                  >
                    {formatSignedDeltaMs(app.deltaMs)}
                  </span>
                </button>
              );
            })}
          </div>
        </article>
      </section>

      {/* Dayflow 5 卡每周回顾全景画布（暖杏柔晕外框 + 衬线标题 + 5 大高保真图表） */}
      <div className="st-df-week-canvas">
        {/* 上半区非对称 2 列：左双卡（专注-分心双极微格热力图 + 按时钟对齐的每日时间分布） × 右高卡（真 Squarified Treemap） */}
        <section className="st-week-top">
          <div className="st-week-left-stack">
            {/* Card 1: Dayflow Focus and distraction heat map */}
            <article className="st-card st-df-wcard">
              <div className="st-card__head">
                <h3 className="st-df-wcard__title">{t('screenTime.overview.weekHeatmap')}</h3>
                <div className="st-df-heat-legend">
                  <div className="st-df-heat-bar" aria-hidden="true" />
                  <div className="st-df-heat-labels">
                    <span>{t('screenTime.overview.weekLegendFocus')}</span>
                    <span>{t('screenTime.overview.weekLegendDistract')}</span>
                  </div>
                </div>
              </div>

              <div className="st-heatmap-wrap" onMouseLeave={() => setHoveredHeat(null)}>
                <div
                  className="st-df-heat-grid"
                  style={{ gridTemplateColumns: `34px repeat(${Math.max(1, heatHours.length)}, minmax(0, 1fr))` }}
                  role="img"
                  aria-label={t('screenTime.overview.weekHeatmap')}
                >
                  {heatDays.map((dk) => {
                    const rowCells = data.heatmap.filter((c) => c.dayKey === dk);
                    const label = formatWeekdayShort(dk);
                    return (
                      <div key={dk} style={{ display: 'contents' }}>
                        <span className="st-heat-day">{label}</span>
                        {rowCells.map((cell) => {
                          const intensity = Math.min(1, cell.activeMs / (45 * 60_000));
                          let bg = 'var(--st-df-heat-empty)';
                          if (cell.activeMs > 0) {
                            if (cell.balance >= 0.08) {
                              bg = `color-mix(in srgb, #4f76f6 ${Math.round(22 + intensity * 74)}%, var(--st-df-heat-empty))`;
                            } else if (cell.balance <= -0.08) {
                              bg = `color-mix(in srgb, #f66d44 ${Math.round(28 + intensity * 68)}%, var(--st-df-heat-empty))`;
                            } else {
                              bg = `color-mix(in srgb, #8ea4f8 ${Math.round(24 + intensity * 56)}%, var(--st-df-heat-empty))`;
                            }
                          }
                          return (
                            <button
                              key={`${dk}-${cell.hour}`}
                              type="button"
                              className="st-df-heat-cell"
                              style={{ background: bg }}
                              onMouseEnter={() =>
                                setHoveredHeat({
                                  dayKey: dk,
                                  dayLabel: label,
                                  hour: cell.hour,
                                  activeMs: cell.activeMs,
                                  focusMs: cell.focusMs,
                                  distractMs: cell.distractMs,
                                })
                              }
                              onClick={() => {
                                st.setDayKey(dk);
                                st.setPeriod('day');
                              }}
                              aria-label={`${dk} ${cell.hour}:00`}
                            />
                          );
                        })}
                      </div>
                    );
                  })}
                </div>

                {/* Dayflow 风格底部小时刻度轴 */}
                <div
                  className="st-df-heat-axis cn-numeric"
                  style={{ gridTemplateColumns: `34px repeat(${Math.max(1, heatHours.length)}, minmax(0, 1fr))` }}
                >
                  <span />
                  {heatHours.map((h, i) => (
                    <span key={h}>{i % 2 === 0 ? `${String(h).padStart(2, '0')}:00` : ''}</span>
                  ))}
                </div>
              </div>

              <div className="st-rhythm-readout cn-numeric" style={{ minHeight: 18 }}>
                {hoveredHeat ? (
                  <>
                    <strong>
                      {hoveredHeat.dayLabel} {hoveredHeat.dayKey.slice(5)} · {String(hoveredHeat.hour).padStart(2, '0')}:00
                    </strong>
                    <span style={{ color: '#4f76f6' }}>
                      {t('screenTime.stagesShort.flow')} {formatDuration(hoveredHeat.focusMs)}
                    </span>
                    <span style={{ color: '#f66d44' }}>
                      {t('screenTime.stagesShort.distract')} {formatDuration(hoveredHeat.distractMs)}
                    </span>
                  </>
                ) : rhythm.goldenStart !== null ? (
                  <span style={{ color: 'var(--st-ink-3)' }}>
                    {isZh ? '最常专注时段' : 'Peak focus'}{' '}
                    <strong style={{ color: 'var(--st-ink-2)' }}>
                      {String(rhythm.goldenStart).padStart(2, '0')}:00–{String(rhythm.goldenStart + 2).padStart(2, '0')}:00
                    </strong>
                  </span>
                ) : null}
              </div>
            </article>

            {/* Card 2: Dayflow Time distribution（按真实时钟定位的多色连续活动带） */}
            <article className="st-card st-df-wcard">
              <div className="st-card__head">
                <h3 className="st-df-wcard__title">{t('screenTime.overview.weekDist')}</h3>
                <span className="st-card__meta cn-numeric">
                  {isZh
                    ? `日均 ${formatDuration(Math.round(data.totals.activeMs / Math.max(1, data.activeDays)))}`
                    : `Avg ${formatDuration(Math.round(data.totals.activeMs / Math.max(1, data.activeDays)))}/d`}
                </span>
              </div>
              {(() => {
                const minH = heatHours[0] ?? 8;
                const maxH = heatHours[heatHours.length - 1] ?? 22;
                const spanH = Math.max(1, maxH - minH + 1);
                return (
                  <div className="st-df-dist-wrap">
                    {data.days.map((d) => {
                      const dayCells = data.heatmap.filter((c) => c.dayKey === d.dayKey);
                      const runs = buildDayChronoRuns(dayCells, minH, maxH);
                      return (
                        <button
                          key={d.dayKey}
                          type="button"
                          className="st-df-dist-row"
                          onClick={() => {
                            st.setDayKey(d.dayKey);
                            st.setPeriod('day');
                          }}
                        >
                          <span className="st-heat-day cn-numeric" style={{ width: 48 }}>
                            {formatWeekdayShort(d.dayKey)}
                          </span>
                          <div className="st-df-dist-track">
                            {runs.map((r, ri) => {
                              const leftPct = ((r.startHour - minH) / spanH) * 100;
                              const widthPct = Math.max(2.5, ((r.endHour - r.startHour) / spanH) * 100);
                              return (
                                <span
                                  key={ri}
                                  className="st-df-dist-seg"
                                  style={{
                                    left: `${leftPct}%`,
                                    width: `calc(${widthPct}% - 2px)`,
                                    background: DAYFLOW_STAGE_PALETTE[r.stage].bar,
                                  }}
                                  title={`${String(r.startHour).padStart(2, '0')}:00–${String(r.endHour).padStart(2, '0')}:00 · ${t(`screenTime.stages.${r.stage}`)} (${formatDuration(r.activeMs)})`}
                                />
                              );
                            })}
                          </div>
                          <span className="st-app-dur cn-numeric" style={{ textAlign: 'right', minWidth: 44 }}>
                            {formatDuration(d.totals.activeMs)}
                          </span>
                        </button>
                      );
                    })}
                    <div className="st-df-dist-axis cn-numeric">
                      <span style={{ width: 48 }} />
                      <div className="st-df-dist-ticks">
                        {[0, 0.25, 0.5, 0.75, 1].map((p) => {
                          const hr = Math.min(24, Math.round(minH + p * spanH));
                          return <span key={p}>{String(hr).padStart(2, '0')}:00</span>;
                        })}
                      </div>
                      <span style={{ width: 44 }} />
                    </div>
                  </div>
                );
              })()}
            </article>
          </div>

          {/* Card 3: Dayflow Most used per category（真 Squarified 双级面积比例 Treemap） */}
          <article className="st-card st-df-wcard">
            <div className="st-card__head">
              <h3 className="st-df-wcard__title">{t('screenTime.overview.weekTreemap')}</h3>
              <span className="st-card__meta cn-numeric">{formatDuration(data.totals.activeMs)}</span>
            </div>
            <DayflowTreemap
              groups={data.treemap}
              stageLabel={(s) => t(`screenTime.stages.${s}`)}
              onSelectApp={onSelectApp}
            />
          </article>
        </section>

        {/* 下半区 2 列：Card 4 高频应用白底徽章切换关系网 × Card 5 丝带渐变三级桑基流 */}
        <section className="st-week-bottom">
          <article className="st-card st-df-wcard">
            <div className="st-card__head">
              <h3 className="st-df-wcard__title">{t('screenTime.overview.weekNetwork')}</h3>
              <span className="st-card__meta cn-numeric">
                {data.networkNodes.length} · {data.networkEdges.length}
              </span>
            </div>
            <AppNetworkSvg
              nodes={data.networkNodes}
              edges={data.networkEdges}
              onSelectApp={onSelectApp}
            />
          </article>

          <article className="st-card st-df-wcard">
            <div className="st-card__head">
              <h3 className="st-df-wcard__title">{t('screenTime.overview.weekSankey')}</h3>
              <span className="st-card__meta cn-numeric">{formatDuration(data.totals.activeMs)}</span>
            </div>
            <SankeyFlowSvg
              links={data.sankeyLinks}
              nodes={data.networkNodes}
              totalMs={data.sankeyTotalMs && data.sankeyTotalMs > 0 ? data.sankeyTotalMs : data.totals.activeMs}
              stageLabel={(s) => t(`screenTime.stages.${s}`)}
              onSelectApp={onSelectApp}
            />
          </article>
        </section>
      </div>

      {/* Row 4: 周分时分布（全宽） */}
      <article className="st-card">
        <div className="st-card__head">
          <h3 className="st-card__title">{t('screenTime.overview.hourlyDist')}</h3>
          {rhythm.goldenStart !== null && (
            <span
              className="st-stage-chip cn-numeric"
              style={{ background: 'var(--st-flow-soft)', color: 'var(--st-flow)' }}
            >
              <Sparkles size={11} />
              <span>
                {isZh ? '高效时段' : 'Peak Window'}{' '}
                {String(rhythm.goldenStart).padStart(2, '0')}:00–
                {String(rhythm.goldenStart + 2).padStart(2, '0')}:00
              </span>
            </span>
          )}
        </div>
        <div className="st-rhythm-stage" style={{ height: 112 }}>
          <div className="st-rhythm-bars">
            {rhythm.hours.map((h) => {
              const isGolden =
                rhythm.goldenStart !== null &&
                (h.hour === rhythm.goldenStart || h.hour === rhythm.goldenStart + 1);
              const fPct = (h.focusMs / rhythm.maxHourMs) * 100;
              const oPct = (h.otherMs / rhythm.maxHourMs) * 100;
              const dPct = (h.distractMs / rhythm.maxHourMs) * 100;
              return (
                <div
                  key={h.hour}
                  className={`st-rhythm-col${isGolden ? ' is-golden' : ''}`}
                  data-tip={`${String(h.hour).padStart(2, '0')}:00 · ${formatDuration(h.activeMs)}`}
                >
                  {h.activeMs === 0 ? (
                    <div className="st-rhythm-empty-tick" />
                  ) : (
                    <div className="st-rhythm-stack">
                      {dPct > 0 && (
                        <span className="st-rhythm-seg" style={{ height: `${Math.max(2, dPct)}%`, background: 'var(--st-distract)' }} />
                      )}
                      {oPct > 0 && (
                        <span className="st-rhythm-seg" style={{ height: `${Math.max(2, oPct)}%`, background: 'var(--st-browse)' }} />
                      )}
                      {fPct > 0 && (
                        <span className="st-rhythm-seg" style={{ height: `${Math.max(2, fPct)}%`, background: 'var(--st-flow)' }} />
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        <div className="st-gantt-hours cn-numeric">
          {[0, 6, 12, 18, 23].map((h) => (
            <span key={h}>{String(h).padStart(2, '0')}:00</span>
          ))}
        </div>
      </article>

      {/* Row 5: 左交互式本周应用胶囊环 × 右本周常见中断 */}
      <section className="st-day-ring-row">
        <AppCapsuleRingCard
          title={isZh ? '应用分布' : 'App Breakdown'}
          periodCaption={isZh ? '近 7 日总计' : 'Last 7 days'}
          apps={toyboxApps}
          totalMs={data.totals.activeMs}
          onSelectApp={onSelectApp}
        />

        <article className="st-card">
          <div className="st-card__head">
            <h3 className="st-card__title">{t('screenTime.overview.driftDiagnosis')}</h3>
            <span className="st-card__meta cn-numeric">
              {isZh
                ? `切换 ${data.switchCount.toLocaleString()} 次`
                : `${data.switchCount.toLocaleString()} switches`}
            </span>
          </div>
          {driftPaths.length === 0 ? (
            <div style={{ padding: '18px 0', fontSize: 12.5, color: 'var(--st-ink-3)' }}>
              {t('screenTime.overview.noDriftYet')}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {driftPaths.map(({ edge, from, to }, idx) => {
                const pct = Math.max(10, Math.round((edge.count / maxDriftCount) * 100));
                return (
                  <div key={`${edge.sourceId}-${edge.targetId}-${idx}`} className="st-drift-row st-drift-row--bar">
                    <span className="st-drift-row__fill" style={{ width: `${pct}%` }} aria-hidden="true" />
                    <span className="st-sensitive cn-truncate" style={{ color: 'var(--st-flow)', position: 'relative' }}>
                      {from.displayName}
                    </span>
                    <ArrowRight size={13} style={{ flex: 'none', color: 'var(--st-ink-3)', position: 'relative' }} />
                    <span className="st-sensitive cn-truncate" style={{ color: 'var(--st-distract)', position: 'relative' }}>
                      {to.displayName}
                    </span>
                    <span
                      className="cn-numeric"
                      style={{ marginLeft: 'auto', color: 'var(--st-ink-2)', whiteSpace: 'nowrap', position: 'relative' }}
                    >
                      {edge.count}×
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </article>
      </section>

      {/* 底栏：100% 全宽沉浸式应用积木池 */}
      <AppToyboxFooter
        apps={toyboxApps}
        totalMs={data.totals.activeMs}
        periodLabel={isZh ? '近 7 日' : 'Last 7 days'}
        resetKey={`week-${data.startDay}-${data.endDay}`}
        onSelectApp={onSelectApp}
      />
    </>
  );
}

function StageDonut({
  flowMs,
  createMs,
  browseMs,
  distractMs,
  centerLabel,
}: {
  flowMs: number;
  createMs: number;
  browseMs: number;
  distractMs: number;
  centerLabel: string;
}) {
  const total = flowMs + createMs + browseMs + distractMs;
  const r = 32;
  const c = 2 * Math.PI * r;
  const segs =
    total > 0
      ? [
          { ms: flowMs, color: 'var(--st-flow)' },
          { ms: createMs, color: 'var(--st-create)' },
          { ms: browseMs, color: 'var(--st-browse)' },
          { ms: distractMs, color: 'var(--st-distract)' },
        ].filter((s) => s.ms > 0)
      : [];
  let acc = 0;
  return (
    <svg width="82" height="82" viewBox="0 0 82 82" style={{ flex: 'none' }} aria-hidden="true">
      <circle cx="41" cy="41" r={r} fill="none" stroke="var(--st-hover)" strokeWidth="9" />
      <g transform="rotate(-90 41 41)">
        {segs.map((seg, i) => {
          const frac = seg.ms / total;
          const len = frac * c;
          const gap = segs.length > 1 ? 1.5 : 0;
          const offset = -acc * c;
          acc += frac;
          return (
            <circle
              key={i}
              cx="41"
              cy="41"
              r={r}
              fill="none"
              stroke={seg.color}
              strokeWidth="9"
              strokeDasharray={`${Math.max(0, len - gap)} ${c}`}
              strokeDashoffset={offset}
            />
          );
        })}
      </g>
      <text x="41" y="45" textAnchor="middle" fontSize="14" fontWeight="700" fill="var(--st-ink)" className="cn-numeric">
        {centerLabel}
      </text>
    </svg>
  );
}

function MiniLegend({ color, label, value }: { color: string; label: string; value: string }) {
  return (
    <div className="st-legend-item">
      <span className="st-legend-dot" style={{ background: color }} />
      <span className="cn-truncate">{label}</span>
      <span className="cn-numeric" style={{ marginLeft: 'auto', color: 'var(--st-ink)' }}>
        {value}
      </span>
    </div>
  );
}

function DayflowTreemap({
  groups,
  stageLabel,
  onSelectApp,
}: {
  groups: { stage: ScreenStage; totalMs: number; deltaMs: number; apps: WeekCategoryApp[] }[];
  stageLabel: (s: ScreenStage) => string;
  onSelectApp?: (appId: number) => void;
}) {
  const outerRects = useMemo(
    () =>
      squarifyLayout(
        groups.map((g) => ({
          id: g.stage,
          value: Math.max(g.totalMs, 1),
          data: g,
        })),
        1.12,
      ),
    [groups],
  );

  if (outerRects.length === 0) {
    return (
      <div style={{ height: 320, display: 'grid', placeItems: 'center', color: 'var(--st-ink-3)', fontSize: 12 }}>
        —
      </div>
    );
  }

  return (
    <div className="st-df-tm-stage">
      {outerRects.map((gr) => {
        const grp = gr.data;
        const pal = DAYFLOW_STAGE_PALETTE[grp.stage];
        const innerAspect = Math.max(0.5, gr.w / Math.max(12, gr.h));
        const innerRects = squarifyLayout(
          grp.apps.slice(0, 6).map((a) => ({
            id: String(a.appId),
            value: Math.max(a.durationMs, 1),
            data: a,
          })),
          innerAspect,
        );
        return (
          <div
            key={gr.id}
            className="st-df-tm-group"
            style={{
              left: `calc(${gr.x}% + 2px)`,
              top: `calc(${gr.y}% + 2px)`,
              width: `calc(${gr.w}% - 4px)`,
              height: `calc(${gr.h}% - 4px)`,
              background: pal.tint,
              borderColor: pal.border,
            }}
          >
            <div className="st-df-tm-group__head" style={{ color: pal.text }}>
              <span className="cn-truncate">{stageLabel(grp.stage)}</span>
              <span className="cn-numeric">{formatDuration(grp.totalMs)}</span>
            </div>
            <div className="st-df-tm-group__body">
              {innerRects.map((ar) => {
                const app = ar.data;
                const compact = ar.w < 30 || ar.h < 28;
                return (
                  <button
                    key={ar.id}
                    type="button"
                    className={`st-df-tm-cell${compact ? ' is-compact' : ''}`}
                    style={{
                      left: `calc(${ar.x}% + 1.5px)`,
                      top: `calc(${ar.y}% + 1.5px)`,
                      width: `calc(${ar.w}% - 3px)`,
                      height: `calc(${ar.h}% - 3px)`,
                      borderColor: pal.border,
                    }}
                    title={`${app.displayName} · ${formatDuration(app.durationMs)} (${formatSignedDeltaMs(app.deltaMs)})`}
                    onClick={() => onSelectApp?.(app.appId)}
                  >
                    <span className="st-df-tm-cell__name st-sensitive cn-truncate">{app.displayName}</span>
                    {!compact && (
                      <span className="st-df-tm-cell__dur cn-numeric">{formatDuration(app.durationMs)}</span>
                    )}
                    {!compact && Math.abs(app.deltaMs) >= 60_000 && (
                      <span
                        className="st-df-tm-cell__delta cn-numeric"
                        style={{ color: app.deltaMs >= 0 ? 'var(--st-good)' : 'var(--st-distract)' }}
                      >
                        {formatSignedDeltaMs(app.deltaMs)}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function AppNetworkSvg({
  nodes,
  edges,
  onSelectApp,
}: {
  nodes: AppNetworkNode[];
  edges: AppNetworkEdge[];
  onSelectApp?: (appId: number) => void;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const [hoverNodeId, setHoverNodeId] = useState<number | null>(null);

  if (nodes.length === 0) {
    return (
      <div style={{ height: 248, display: 'grid', placeItems: 'center', color: 'var(--st-ink-3)', fontSize: 12 }}>
        —
      </div>
    );
  }

  // 区分工作流节点（左/下方蓝弧）与分心节点（右上方珊瑚弧），复刻 Dayflow 关系网视觉簇分离
  const driftTargets = new Set<number>();
  for (const e of edges) {
    if (e.isDrift) driftTargets.add(e.targetId);
  }

  const cx = 185;
  const cy = 132;
  const pos = new Map<number, { x: number; y: number; r: number; isDrift: boolean }>();
  const maxDur = Math.max(1, ...nodes.map((n) => n.durationMs));

  const hub = nodes[0]!;
  pos.set(hub.appId, { x: cx, y: cy, r: 23, isDrift: false });

  const others = nodes.slice(1);
  const driftNodes = others.filter((n) => driftTargets.has(n.appId));
  const workNodes = others.filter((n) => !driftTargets.has(n.appId));

  // 中断应用排在右侧扇形弧，确保节点与文字均留在 viewBox 安全区内
  driftNodes.forEach((n, i) => {
    const t = driftNodes.length === 1 ? 0.5 : i / (driftNodes.length - 1);
    const angle = -Math.PI * 0.34 + t * Math.PI * 0.6;
    const rad = i % 2 === 0 ? 100 : 78;
    const r = 13 + (n.durationMs / maxDur) * 6;
    const x = Math.max(36, Math.min(344, cx + Math.cos(angle) * rad));
    const y = Math.max(30, Math.min(238, cy + Math.sin(angle) * rad));
    pos.set(n.appId, { x, y, r, isDrift: true });
  });

  // 正常切换应用分布在左侧与下方扇形弧
  workNodes.forEach((n, i) => {
    const t = workNodes.length === 1 ? 0.5 : i / (workNodes.length - 1);
    const angle = Math.PI * 0.38 + t * Math.PI * 1.18;
    const rad = i % 2 === 0 ? 94 : 70;
    const r = 13 + (n.durationMs / maxDur) * 6;
    const x = Math.max(36, Math.min(344, cx + Math.cos(angle) * rad));
    const y = Math.max(30, Math.min(238, cy + Math.sin(angle) * rad));
    pos.set(n.appId, { x, y, r, isDrift: false });
  });

  const maxEdge = Math.max(1, ...edges.map((e) => e.count));
  const connectedIds = new Set<number>();
  if (hoverNodeId !== null) {
    connectedIds.add(hoverNodeId);
    for (const e of edges) {
      if (e.sourceId === hoverNodeId) connectedIds.add(e.targetId);
      if (e.targetId === hoverNodeId) connectedIds.add(e.sourceId);
    }
  }
  const hoverNode = hoverNodeId !== null ? nodes.find((n) => n.appId === hoverNodeId) ?? null : null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <svg
        viewBox="0 0 380 280"
        style={{ width: '100%', height: 'auto', maxHeight: 280, display: 'block' }}
        role="img"
        onMouseLeave={() => setHoverNodeId(null)}
      >
        <defs>
          <filter id="st-df-medallion-shadow" x="-30%" y="-30%" width="160%" height="160%">
            <feDropShadow dx="0" dy="2" stdDeviation="3" floodColor="#000" floodOpacity="0.12" />
          </filter>
          {nodes.map((n) => {
            const p = pos.get(n.appId);
            if (!p) return null;
            return (
              <clipPath key={`clip-${n.appId}`} id={`st-net-clip-${n.appId}`}>
                <circle r={p.r - 4} cx="0" cy="0" />
              </clipPath>
            );
          })}
        </defs>

        {edges.map((e, i) => {
          const a = pos.get(e.sourceId);
          const b = pos.get(e.targetId);
          if (!a || !b) return null;
          const mx = (a.x + b.x) / 2 + (a.y - b.y) * 0.18;
          const my = (a.y + b.y) / 2 + (b.x - a.x) * 0.18;
          const strokeW = 1.0 + (e.count / maxEdge) * 2.8;
          const isLinked =
            hoverNodeId === null || e.sourceId === hoverNodeId || e.targetId === hoverNodeId;
          const strokeCol = e.isDrift ? '#ef6c4d' : '#4f76f6';
          return (
            <g key={i} opacity={isLinked ? 1 : 0.12} style={{ transition: 'opacity 140ms ease' }}>
              <path
                d={`M ${a.x} ${a.y} Q ${mx} ${my} ${b.x} ${b.y}`}
                fill="none"
                stroke={strokeCol}
                strokeOpacity={hoverNodeId !== null && isLinked ? 0.88 : e.isDrift ? 0.52 : 0.42}
                strokeWidth={strokeW}
                strokeLinecap="round"
              />
              {hoverNodeId !== null && isLinked && (
                <text
                  x={(a.x + 2 * mx + b.x) / 4}
                  y={(a.y + 2 * my + b.y) / 4}
                  textAnchor="middle"
                  fontSize="9.5"
                  fontWeight="700"
                  fill={strokeCol}
                  className="cn-numeric"
                >
                  {e.count}×
                </text>
              )}
            </g>
          );
        })}

        {nodes.map((n, idx) => {
          const p = pos.get(n.appId);
          if (!p) return null;
          const ringCol = p.isDrift ? '#ef6c4d' : '#4f76f6';
          const fallbackFill = n.dominantColor || fallbackColorForName(n.displayName);
          const iconSrc = assetUrl(n.iconRelPath);
          const dimmed = hoverNodeId !== null && !connectedIds.has(n.appId);
          return (
            <g
              key={n.appId}
              transform={`translate(${p.x}, ${p.y})`}
              opacity={dimmed ? 0.24 : 1}
              style={{ cursor: 'pointer', transition: 'opacity 140ms ease' }}
              onMouseEnter={() => setHoverNodeId(n.appId)}
              onClick={() => onSelectApp?.(n.appId)}
            >
              {idx === 0 && (
                <circle r={p.r + 5} fill="none" stroke="#4f76f6" strokeOpacity="0.22" strokeWidth="2.5" />
              )}
              {/* Dayflow 标志性白底悬浮圆章 + 柔彩描边 */}
              <circle
                r={p.r}
                fill="var(--st-card)"
                stroke={ringCol}
                strokeOpacity={idx === 0 ? 0.85 : 0.55}
                strokeWidth={idx === 0 ? 2.2 : 1.5}
                filter="url(#st-df-medallion-shadow)"
              />
              {iconSrc ? (
                <image
                  href={iconSrc}
                  x={-(p.r - 4)}
                  y={-(p.r - 4)}
                  width={(p.r - 4) * 2}
                  height={(p.r - 4) * 2}
                  clipPath={`url(#st-net-clip-${n.appId})`}
                />
              ) : (
                <>
                  <circle r={p.r - 4} fill={fallbackFill} fillOpacity="0.16" />
                  <text y="3.5" textAnchor="middle" fill={fallbackFill} fontSize={p.r > 18 ? 11 : 9.5} fontWeight="700">
                    {n.displayName.slice(0, 2)}
                  </text>
                </>
              )}
              <text
                y={p.r + 12}
                textAnchor="middle"
                fill="var(--st-ink-2)"
                fontSize="9.5"
                className="st-sensitive"
              >
                {truncateSvgLabel(n.displayName, 11)}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="st-rhythm-readout cn-numeric" style={{ minHeight: 20 }}>
        {hoverNode ? (
          <>
            <strong className="st-sensitive">{hoverNode.displayName}</strong>
            <span>{formatDuration(hoverNode.durationMs)}</span>
          </>
        ) : (
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 14, color: 'var(--st-ink-3)' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <span className="st-legend-dot" style={{ background: '#4f76f6' }} />
              {isZh ? '正常切换' : 'Workflow'}
            </span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <span className="st-legend-dot" style={{ background: '#ef6c4d' }} />
              {isZh ? '中断跳转' : 'Interruption'}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

function SankeyFlowSvg({
  links,
  nodes,
  totalMs,
  stageLabel,
  onSelectApp,
}: {
  links: SankeyLink[];
  nodes: AppNetworkNode[];
  totalMs: number;
  stageLabel: (s: ScreenStage) => string;
  onSelectApp?: (appId: number) => void;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const [hoverStage, setHoverStage] = useState<ScreenStage | null>(null);
  const [hoverLinkIdx, setHoverLinkIdx] = useState<number | null>(null);

  const iconByAppId = useMemo(() => {
    const m = new Map<number, string | null>();
    for (const n of nodes) m.set(n.appId, n.iconRelPath);
    return m;
  }, [nodes]);

  if (links.length === 0 || totalMs <= 0) {
    return (
      <div style={{ height: 248, display: 'grid', placeItems: 'center', color: 'var(--st-ink-3)', fontSize: 12 }}>
        —
      </div>
    );
  }

  const { topLinks, drawnTotalMs, baseTotalMs, coveragePct, isFullCoverage, activeStages, stageSums } =
    buildSankeyModel(links, totalMs, 7);
  if (topLinks.length === 0 || drawnTotalMs <= 0) {
    return (
      <div style={{ height: 248, display: 'grid', placeItems: 'center', color: 'var(--st-ink-3)', fontSize: 12 }}>
        —
      </div>
    );
  }
  const linkTotal = Math.max(1, drawnTotalMs);

  // 动态计算画布高度并使用 water-filling 归一化，确保任何小占比条目都不超出底部安全区
  const W = 560;
  const padY = 18;
  const stageGap = 10;
  const rightGap = 8;
  const minStageH = 26;
  const minRightH = 26;
  const minUsableForStages = activeStages.length * (minStageH + 10);
  const minUsableForRight = topLinks.length * (minRightH + rightGap);
  const usableH = Math.max(244, minUsableForStages, minUsableForRight);
  const H = usableH + padY * 2;

  const stageBands = allocateColumnHeights(
    activeStages.map((s) => stageSums.get(s) ?? 0),
    usableH,
    minStageH,
    stageGap,
  );
  const stageRects = new Map<ScreenStage, { y: number; h: number; cursor: number }>();
  activeStages.forEach((s, idx) => {
    const b = stageBands[idx]!;
    stageRects.set(s, { y: padY + b.y, h: b.h, cursor: padY + b.y });
  });

  const rightBands = allocateColumnHeights(
    topLinks.map((l) => l.durationMs),
    usableH,
    minRightH,
    rightGap,
  );
  const rightNodes = topLinks.map((l, idx) => {
    const b = rightBands[idx]!;
    return { link: l, y: padY + b.y, h: b.h };
  });

  const hoveredLink = hoverLinkIdx !== null ? topLinks[hoverLinkIdx] ?? null : null;
  const hoverAppStage = hoveredLink?.stage ?? null;
  let leftCursor = padY;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        style={{ width: '100%', height: 'auto', display: 'block' }}
        role="img"
        onMouseLeave={() => {
          setHoverStage(null);
          setHoverLinkIdx(null);
        }}
      >
        <defs>
          {activeStages.map((s) => (
            <linearGradient key={`g-l-${s}`} id={`st-sk-l-${s}`} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#b8ada4" stopOpacity="0.24" />
              <stop offset="100%" stopColor={DAYFLOW_STAGE_PALETTE[s].bar} stopOpacity="0.34" />
            </linearGradient>
          ))}
          {rightNodes.map((rn, idx) => (
            <linearGradient key={`g-r-${idx}`} id={`st-sk-r-${idx}`} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor={DAYFLOW_STAGE_PALETTE[rn.link.stage].bar} stopOpacity="0.32" />
              <stop offset="100%" stopColor={fallbackColorForName(rn.link.appName)} stopOpacity="0.34" />
            </linearGradient>
          ))}
        </defs>

        {/* 左列总柱（与中/右绘制集合严格守恒，超出部分在底部说明占近 7 日覆盖率，B8 / P3-01） */}
        <rect x="6" y={padY} width="6" height={usableH} rx="3" fill="#b8ada4" fillOpacity="0.55" />
        <text x="18" y={padY + usableH / 2 - 4} fontSize="10" fontWeight="600" fill="var(--st-ink-2)">
          {!isFullCoverage
            ? isZh
              ? `前 ${topLinks.length} 项`
              : `Top ${topLinks.length}`
            : isZh
              ? '近 7 日总计'
              : '7d Total'}
        </text>
        <text x="18" y={padY + usableH / 2 + 10} fontSize="11" fontWeight="700" fill="var(--st-ink)" className="cn-numeric">
          {formatDuration(drawnTotalMs)}
        </text>

        {/* 左 → 中 丝带渐变流 */}
        {activeStages.map((s) => {
          const sr = stageRects.get(s)!;
          const sum = stageSums.get(s) ?? 0;
          const pct = Math.round((sum / linkTotal) * 100);
          const lh = (sum / linkTotal) * usableH;
          const y0 = leftCursor;
          const y1 = leftCursor + lh;
          leftCursor = y1;
          const x0 = 14;
          const x1 = 186;
          const cxm = (x0 + x1) / 2;
          const d = `M ${x0} ${y0} C ${cxm} ${y0}, ${cxm} ${sr.y}, ${x1} ${sr.y} L ${x1} ${sr.y + sr.h} C ${cxm} ${sr.y + sr.h}, ${cxm} ${y1}, ${x0} ${y1} Z`;
          const lit =
            (hoverStage === null && hoverAppStage === null) ||
            hoverStage === s ||
            hoverAppStage === s;
          const barCol = DAYFLOW_STAGE_PALETTE[s].bar;
          return (
            <g
              key={`l-${s}`}
              onMouseEnter={() => {
                setHoverStage(s);
                setHoverLinkIdx(null);
              }}
              style={{ cursor: 'pointer', transition: 'opacity 140ms ease' }}
              opacity={lit ? 1 : 0.28}
            >
              <path d={d} fill={`url(#st-sk-l-${s})`} />
              <rect x={x1} y={sr.y} width="6" height={sr.h} rx="3" fill={barCol} />
              <text x={x1 + 12} y={sr.y + sr.h / 2 - 2} fontSize="10.5" fontWeight="600" fill="var(--st-ink)">
                {stageLabel(s)}
              </text>
              <text
                x={x1 + 12}
                y={sr.y + sr.h / 2 + 10}
                fontSize="9.5"
                fill="var(--st-ink-3)"
                className="cn-numeric"
              >
                {formatDuration(sum)} · {pct}%
              </text>
            </g>
          );
        })}

        {/* 中 → 右 丝带渐变流 + 真实应用图标 + 双行标注 */}
        {rightNodes.map((rn, idx) => {
          const sr = stageRects.get(rn.link.stage);
          if (!sr) return null;
          const ratioInStage = rn.link.durationMs / Math.max(1, stageSums.get(rn.link.stage) ?? 1);
          const sh = Math.max(4, ratioInStage * sr.h);
          const sy0 = Math.min(sr.y + sr.h - sh, sr.cursor);
          sr.cursor += sh;
          const x0 = 278;
          const x1 = 382;
          const cxm = (x0 + x1) / 2;
          const d = `M ${x0} ${sy0} C ${cxm} ${sy0}, ${cxm} ${rn.y}, ${x1} ${rn.y} L ${x1} ${rn.y + rn.h} C ${cxm} ${rn.y + rn.h}, ${cxm} ${sy0 + sh}, ${x0} ${sy0 + sh} Z`;
          const lit =
            (hoverStage === null && hoverLinkIdx === null) ||
            hoverStage === rn.link.stage ||
            hoverLinkIdx === idx;
          const pct = Math.round((rn.link.durationMs / linkTotal) * 100);
          const iconSrc = assetUrl(iconByAppId.get(rn.link.appId));
          const appCol = fallbackColorForName(rn.link.appName);
          const midY = rn.y + rn.h / 2;

          return (
            <g
              key={`r-${rn.link.stage}-${rn.link.appId}-${idx}`}
              onMouseEnter={() => {
                setHoverLinkIdx(idx);
                setHoverStage(null);
              }}
              onClick={() => onSelectApp?.(rn.link.appId)}
              style={{ cursor: 'pointer', transition: 'opacity 140ms ease' }}
              opacity={lit ? 1 : 0.28}
            >
              <path d={d} fill={`url(#st-sk-r-${idx})`} />
              <rect x={x1} y={rn.y} width="5" height={rn.h} rx="2.5" fill={appCol} />
              {iconSrc ? (
                <image href={iconSrc} x={x1 + 10} y={midY - 7} width="14" height="14" />
              ) : (
                <rect x={x1 + 10} y={midY - 7} width="14" height="14" rx="3.5" fill={appCol} fillOpacity="0.2" />
              )}
              <text
                x={x1 + 29}
                y={midY - 2}
                fontSize="10.5"
                fontWeight="600"
                fill="var(--st-ink)"
                className="st-sensitive"
              >
                {truncateSvgLabel(rn.link.appName, 16)}
              </text>
              <text
                x={x1 + 29}
                y={midY + 9.5}
                fontSize="9"
                fill="var(--st-ink-3)"
                className="cn-numeric"
              >
                {formatDuration(rn.link.durationMs)} · {pct}%
              </text>
            </g>
          );
        })}
      </svg>

      {/* 原地读数栏（替代 AI 教程文案） */}
      <div className="st-rhythm-readout cn-numeric" style={{ minHeight: 20 }}>
        {hoveredLink ? (
          <>
            <span className="st-legend-dot" style={{ background: DAYFLOW_STAGE_PALETTE[hoveredLink.stage].bar }} />
            <strong className="st-sensitive">{hoveredLink.appName}</strong>
            <span style={{ color: 'var(--st-ink-3)' }}>{stageLabel(hoveredLink.stage)}</span>
            <span style={{ marginLeft: 'auto', color: 'var(--st-ink-2)' }}>
              {formatDuration(hoveredLink.durationMs)} · {Math.round((hoveredLink.durationMs / linkTotal) * 100)}%
            </span>
          </>
        ) : hoverStage ? (
          <>
            <span className="st-legend-dot" style={{ background: DAYFLOW_STAGE_PALETTE[hoverStage].bar }} />
            <strong>{stageLabel(hoverStage)}</strong>
            <span style={{ marginLeft: 'auto', color: 'var(--st-ink-2)' }}>
              {formatDuration(stageSums.get(hoverStage) ?? 0)} ·{' '}
              {Math.round(((stageSums.get(hoverStage) ?? 0) / linkTotal) * 100)}%
            </span>
          </>
        ) : (
          <span style={{ color: 'var(--st-ink-3)' }}>
            {!isFullCoverage
              ? isZh
                ? `前 ${topLinks.length} 项合计 ${formatDuration(drawnTotalMs)}（占近 7 日 ${coveragePct}% · 全周期 ${formatDuration(baseTotalMs)}）`
                : `Top ${topLinks.length}: ${formatDuration(drawnTotalMs)} (${coveragePct}% of ${formatDuration(baseTotalMs)} 7d total)`
              : isZh
                ? `共 ${topLinks.length} 个常用应用 · 100% 覆盖`
                : `${topLinks.length} top apps · 100% coverage`}
          </span>
        )}
      </div>
    </div>
  );
}
