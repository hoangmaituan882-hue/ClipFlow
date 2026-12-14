// 总览 · 月视图（严格对齐设计稿 §3.3）：
// - Row 1：左 2×2（本月累计 / 连续闭环 Streak / 月日均活跃 / 视觉帧库 & 峰值日）
//         + 中 Hero（Apple Fitness 月度三环 / 热力双模日历，支持选中日即时速览与双击/按钮直达当日）
//         + 右复合（月度 4 分期圆环结构 + 选中日详情速览卡 + 本月主导应用频次榜）
// - Row 2：30 日活动柱图叠加 7 日滚动均线曲线与 4 周切片 × 星期节律对比（周一至周日均时与最高效日）

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowUpRight, CalendarDays, Camera, Flame } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { useSettings } from '@/lib/settings';
import type { MonthDayCell } from '@/lib/types';
import { AnimatedValue } from '@/ui/controls';

import {
  formatDuration,
  formatDurationLong,
  stageColorVar,
  todayDayKey,
} from '../format';
import { ScreenTimeSegmented } from '../ScreenTimeSegmented';
import { useScreenTime } from '../useScreenTimeState';
import { AppCapsuleRingCard } from './AppCapsuleRingCard';
import { AppToyboxFooter, type ToyboxAppItem } from './AppToyboxFooter';

type MonthMode = 'rings' | 'heat';

export function OverviewMonth({
  onSelectApp,
}: {
  onSelectApp?: (appId: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const settings = useSettings();
  const [mode, setMode] = useState<MonthMode>('rings');
  const [selectedDayKey, setSelectedDayKey] = useState<string | null>(null);
  const [hoverCurveDay, setHoverCurveDay] = useState<MonthDayCell | null>(null);
  const [showColdSkeleton, setShowColdSkeleton] = useState(false);

  const [year, month] = useMemo(() => {
    const parts = st.dayKey.split('-').map(Number);
    return [parts[0] || new Date().getFullYear(), parts[1] || new Date().getMonth() + 1];
  }, [st.dayKey]);

  const { data, isLoading } = useQuery({
    queryKey: ['sr-month', year, month],
    queryFn: () => screenRecord.monthOverview(year, month),
    placeholderData: keepPreviousData,
  });

  // 严格使用当前自然月后端聚合的 topApps，不再混用滚动 30 天 appsSummary（P2-10 / D5）
  const toyboxApps = useMemo<ToyboxAppItem[]>(
    () =>
      (data?.topApps ?? [])
        .filter((item) => item.durationMs > 0)
        .map((item) => ({
          appId: item.appId,
          name: item.displayName,
          iconRelPath: item.iconRelPath,
          dominantColor: item.dominantColor,
          stage: item.stage,
          durationMs: item.durationMs,
        })),
    [data?.topApps],
  );

  useEffect(() => {
    if (!isLoading || data) {
      setShowColdSkeleton(false);
      return;
    }
    const timer = window.setTimeout(() => setShowColdSkeleton(true), 150);
    return () => window.clearTimeout(timer);
  }, [isLoading, data]);

  const focusGoalMs = (settings?.screenRecord?.dailyFocusGoalMins ?? 240) * 60_000;
  const today = todayDayKey();
  const modeOptions = useMemo<{ value: MonthMode; label: string }[]>(
    () => [
      { value: 'rings', label: t('screenTime.overview.monthRings') },
      { value: 'heat', label: t('screenTime.overview.monthHeat') },
    ],
    [t],
  );

  const weekdays = useMemo(() => {
    const base = new Date(2026, 0, 5); // Monday
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(base);
      d.setDate(base.getDate() + i);
      return d.toLocaleDateString(i18n.language, { weekday: 'short' });
    });
  }, [i18n.language]);

  // 聚合月度高阶洞察：连续达标闭环 Streak、总帧数、主导应用霸榜天数、星期节律均值
  const monthInsights = useMemo(() => {
    const days = data?.days ?? [];
    let bestStreak = 0;
    let curStreak = 0;
    let closedDays = 0;
    let totalFrames = 0;

    const leadApps = new Map<string, { name: string; days: number; totalMs: number }>();
    const wdAgg = Array.from({ length: 7 }, (_, wd) => ({
      wd,
      activeSum: 0,
      focusSum: 0,
      count: 0,
    }));

    for (const d of days) {
      const fMs = d.totals.flowMs + d.totals.createMs;
      totalFrames += d.frameCount;
      if (fMs >= focusGoalMs) {
        closedDays += 1;
        curStreak += 1;
        if (curStreak > bestStreak) bestStreak = curStreak;
      } else {
        curStreak = 0;
      }
      if (d.topAppName && d.totals.activeMs > 0) {
        const cur = leadApps.get(d.topAppName) ?? { name: d.topAppName, days: 0, totalMs: 0 };
        cur.days += 1;
        cur.totalMs += d.totals.activeMs;
        leadApps.set(d.topAppName, cur);
      }
      if (d.totals.activeMs > 0 && d.weekday >= 0 && d.weekday < 7) {
        const slot = wdAgg[d.weekday]!;
        slot.activeSum += d.totals.activeMs;
        slot.focusSum += fMs;
        slot.count += 1;
      }
    }

    const wdRows = wdAgg.map((w) => {
      const avgMs = w.count > 0 ? Math.round(w.activeSum / w.count) : 0;
      const focusPct = w.activeSum > 0 ? Math.round((w.focusSum / w.activeSum) * 100) : 0;
      return { ...w, avgMs, focusPct };
    });
    const maxWdAvg = Math.max(1, ...wdRows.map((w) => w.avgMs));
    const bestWd = wdRows
      .filter((w) => w.count > 0)
      .sort((a, b) => b.focusPct - a.focusPct)[0] ?? null;

    // 7 日滚动均线（用于 30 日曲线叠加）
    const rolling7: number[] = days.map((_, idx) => {
      const from = Math.max(0, idx - 6);
      let sum = 0;
      let cnt = 0;
      for (let j = from; j <= idx; j += 1) {
        sum += days[j]!.totals.activeMs;
        cnt += 1;
      }
      return cnt > 0 ? sum / cnt : 0;
    });

    return {
      bestStreak,
      closedDays,
      totalFrames,
      leadApps: Array.from(leadApps.values())
        .sort((a, b) => b.days - a.days || b.totalMs - a.totalMs)
        .slice(0, 5),
      wdRows,
      maxWdAvg,
      bestWd,
      rolling7,
    };
  }, [data?.days, focusGoalMs]);

  if (isLoading && !data) {
    if (!showColdSkeleton) return null;
    return (
      <div className="st-skel-stack" aria-busy="true">
        <div className="st-card st-skel-card" style={{ height: 108 }} />
        <div className="st-card st-skel-card" style={{ height: 340 }} />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="st-card st-empty">
        <h3 className="st-empty__title">{t('screenTime.overview.noMonthData')}</h3>
      </div>
    );
  }

  const leadingBlanks = data.days[0]?.weekday ?? 0;
  const maxActive = Math.max(1, ...data.days.map((d) => d.totals.activeMs));
  const activePreviewCell =
    data.days.find((d) => d.dayKey === selectedDayKey) ??
    data.days.find((d) => d.dayKey === today) ??
    data.days.find((d) => d.dayKey === data.bestDayKey) ??
    data.days.find((d) => d.totals.activeMs > 0) ??
    data.days[0] ??
    null;

  const openDayView = (dk: string) => {
    st.setDayKey(dk);
    st.setPeriod('day');
  };

  return (
    <>
      {/* Row 1 上行：4 枚月度核心 KPI 卡 */}
      <section className="st-month-kpis">
        <article className="st-kpi-tile">
          <span className="st-kpi-tile__label">{isZh ? '本月累计' : t('screenTime.overview.activeTime')}</span>
          <span className="st-kpi-tile__val cn-numeric">
            <AnimatedValue value={formatDurationLong(data.totals.activeMs, i18n.language)} variant="pop" />
          </span>
          <div className="st-mini-meter">
            <span style={{ width: `${Math.min(100, Math.round(data.focusPct))}%`, background: 'var(--st-flow)' }} />
          </div>
          <span className="st-kpi-tile__sub cn-numeric">
            {t('screenTime.overview.focusRatio')} {Math.round(data.focusPct)}%
          </span>
        </article>

        <article className="st-kpi-tile">
          <span className="st-kpi-tile__label">{isZh ? '连续达标' : 'Goal Streak'}</span>
          <span className="st-kpi-tile__val cn-numeric" style={{ color: 'var(--st-good)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <Flame size={17} />
            <AnimatedValue value={`${monthInsights.bestStreak} ${isZh ? '天' : 'd'}`} variant="pop" />
          </span>
          <span className="st-kpi-tile__sub cn-numeric">
            {isZh
              ? `本月达标 ${monthInsights.closedDays} / ${data.days.length} 天`
              : `${monthInsights.closedDays} / ${data.days.length} days met`}
          </span>
        </article>

        <article className="st-kpi-tile">
          <span className="st-kpi-tile__label">{t('screenTime.overview.monthDailyAvg')}</span>
          <span className="st-kpi-tile__val cn-numeric">
            {formatDuration(data.dailyAvgMs)}
          </span>
          <span className="st-kpi-tile__sub cn-numeric">
            {t('screenTime.overview.monthActiveDays')} {data.activeDays} / {data.days.length}
          </span>
        </article>

        <article
          className="st-kpi-tile"
          style={data.bestDayKey ? { cursor: 'pointer' } : undefined}
          onClick={() => {
            if (data.bestDayKey) openDayView(data.bestDayKey);
          }}
        >
          <span className="st-kpi-tile__label">{isZh ? '最高单日' : 'Peak Day'}</span>
          <span className="st-kpi-tile__val cn-numeric">
            {data.bestDayMs > 0 ? formatDuration(data.bestDayMs) : '—'}
          </span>
          <span className="st-kpi-tile__sub cn-numeric">
            {data.bestDayKey ? data.bestDayKey.slice(5) : '—'} ·{' '}
            {monthInsights.totalFrames.toLocaleString()} {isZh ? '帧' : 'frames'}
          </span>
        </article>
      </section>

      {/* Row 1 主体：左侧月度三环/热力双模日历 × 右侧月度结构 + 选中日速览 */}
      <section className="st-month-main">
        <article className="st-card">
          <div className="st-card__head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <h3 className="st-card__title cn-numeric">
                {year}-{String(month).padStart(2, '0')}
              </h3>
              {mode === 'rings' ? (
                <div className="st-month-legend">
                  <span>
                    <i style={{ background: 'var(--st-flow)' }} />
                    {isZh ? '目标' : 'Goal'}
                  </span>
                  <span>
                    <i style={{ background: 'var(--st-create)' }} />
                    {t('screenTime.stages.flow')}
                  </span>
                  <span>
                    <i style={{ background: 'var(--st-good)' }} />
                    {t('screenTime.stages.create')}
                  </span>
                </div>
              ) : (
                <div className="st-month-heat-scale">
                  <span>{isZh ? '低' : 'Low'}</span>
                  {[18, 36, 56, 78].map((a) => (
                    <i
                      key={a}
                      style={{ background: `color-mix(in srgb, var(--st-flow) ${a}%, var(--st-card-subtle))` }}
                    />
                  ))}
                  <span>{isZh ? '高' : 'High'}</span>
                </div>
              )}
            </div>
            <ScreenTimeSegmented options={modeOptions} value={mode} onChange={setMode} />
          </div>

          <div className="st-cal-grid">
            {weekdays.map((wd) => (
              <div key={wd} className="st-cal-wd">
                {wd}
              </div>
            ))}
            {Array.from({ length: leadingBlanks }).map((_, i) => (
              <div key={`blank-${i}`} />
            ))}
            {data.days.map((cell) => {
              const active = cell.totals.activeMs;
              const focusMs = cell.totals.flowMs + cell.totals.createMs;
              const heatAlpha = active > 0 ? Math.round(14 + (active / maxActive) * 56) : 0;
              const heatBg =
                mode === 'heat' && active > 0
                  ? `color-mix(in srgb, var(--st-flow) ${heatAlpha}%, var(--st-card-subtle))`
                  : undefined;
              const isSelected = activePreviewCell?.dayKey === cell.dayKey;

              return (
                <button
                  key={cell.dayKey}
                  type="button"
                  className={`st-cal-cell${cell.dayKey === today ? ' is-today' : ''}${isSelected ? ' is-selected' : ''}`}
                  style={{ background: heatBg }}
                  onClick={() => setSelectedDayKey(cell.dayKey)}
                  onDoubleClick={() => openDayView(cell.dayKey)}
                >
                  <div className="st-cal-cell__head">
                    <span className="cn-numeric">{cell.day}</span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                      {cell.frameCount > 0 && (
                        <Camera size={9.5} style={{ color: 'var(--st-ink-3)', opacity: 0.72 }} />
                      )}
                      {active > 0 && (
                        <span className="cn-numeric" style={{ fontSize: 10.5, color: 'var(--st-ink-3)' }}>
                          {formatDuration(active)}
                        </span>
                      )}
                    </span>
                  </div>
                  {mode === 'rings' ? (
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 5 }}>
                      <MiniTripleRings
                        outer={Math.min(1, focusMs / Math.max(1, focusGoalMs))}
                        mid={active > 0 ? Math.min(1, cell.totals.flowMs / active) : 0}
                        inner={active > 0 ? Math.min(1, cell.totals.createMs / active) : 0}
                      />
                      {cell.topAppName && (
                        <span
                          className="cn-truncate st-sensitive"
                          style={{ fontSize: 10.5, color: 'var(--st-ink-3)', maxWidth: 68 }}
                        >
                          {cell.topAppName}
                        </span>
                      )}
                    </div>
                  ) : (
                    <div style={{ fontSize: 11, color: 'var(--st-ink-2)' }} className="cn-numeric">
                      {active > 0 ? `${Math.round(cell.focusPct)}%` : '—'}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </article>

        {/* 右侧复合栏：选中日速览卡 + 月度分期圆环结构 + 月度主导应用天数榜 */}
        <div className="st-month-aside">
          {activePreviewCell && (
            <article className="st-card">
              <div className="st-card__head">
                <div>
                  <h3 className="st-card__title cn-numeric">{activePreviewCell.dayKey}</h3>
                  <span style={{ fontSize: 11.5, color: 'var(--st-ink-3)' }}>
                    {activePreviewCell.topAppName
                      ? `${isZh ? '最常用' : 'Most used'}：${activePreviewCell.topAppName}`
                      : isZh
                        ? '当日无记录'
                        : 'No activity'}
                  </span>
                </div>
                <MiniTripleRings
                  size={44}
                  outer={Math.min(
                    1,
                    (activePreviewCell.totals.flowMs + activePreviewCell.totals.createMs) /
                      Math.max(1, focusGoalMs),
                  )}
                  mid={
                    activePreviewCell.totals.activeMs > 0
                      ? Math.min(1, activePreviewCell.totals.flowMs / activePreviewCell.totals.activeMs)
                      : 0
                  }
                  inner={
                    activePreviewCell.totals.activeMs > 0
                      ? Math.min(1, activePreviewCell.totals.createMs / activePreviewCell.totals.activeMs)
                      : 0
                  }
                />
              </div>

              <div className="st-today-bar__track" style={{ height: 8 }}>
                {(['flow', 'create', 'browse', 'distract'] as const).map((sg) => {
                  const key = `${sg}Ms` as const;
                  const val = activePreviewCell.totals[key];
                  const pct =
                    activePreviewCell.totals.activeMs > 0
                      ? (val / activePreviewCell.totals.activeMs) * 100
                      : 0;
                  return pct > 0 ? (
                    <span
                      key={sg}
                      className="st-today-bar__seg"
                      style={{ width: `${pct}%`, background: stageColorVar(sg) }}
                    />
                  ) : null;
                })}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6, fontSize: 11.5 }}>
                <div>
                  <div style={{ color: 'var(--st-ink-3)', fontSize: 10.5 }}>{t('screenTime.overview.activeTime')}</div>
                  <strong className="cn-numeric">{formatDuration(activePreviewCell.totals.activeMs)}</strong>
                </div>
                <div>
                  <div style={{ color: 'var(--st-ink-3)', fontSize: 10.5 }}>{t('screenTime.overview.focusRatio')}</div>
                  <strong className="cn-numeric" style={{ color: 'var(--st-flow)' }}>
                    {Math.round(activePreviewCell.focusPct)}%
                  </strong>
                </div>
                <div>
                  <div style={{ color: 'var(--st-ink-3)', fontSize: 10.5 }}>{t('screenTime.overview.frames')}</div>
                  <strong className="cn-numeric">{activePreviewCell.frameCount}</strong>
                </div>
              </div>

              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="st-pill-btn st-pill-btn--primary"
                  style={{ flex: 1, justifyContent: 'center' }}
                  onClick={() => openDayView(activePreviewCell.dayKey)}
                >
                  <span>{isZh ? '查看当日' : 'Open Day'}</span>
                  <ArrowUpRight size={13} />
                </button>
                <button
                  type="button"
                  className="st-pill-btn"
                  onClick={() => {
                    st.setDayKey(activePreviewCell.dayKey);
                    st.navigate('calendar');
                  }}
                  data-tip={isZh ? '在日历中查看' : 'Open in Calendar'}
                >
                  <CalendarDays size={13} />
                </button>
              </div>
            </article>
          )}

          {/* 交互式本月应用胶囊环 */}
          <AppCapsuleRingCard
            compact
            title={isZh ? '应用分布' : 'App Breakdown'}
            periodCaption={
              isZh
                ? `${month} 月总计`
                : new Date(year, month - 1, 1).toLocaleDateString(i18n.language, { month: 'long' })
            }
            apps={toyboxApps}
            totalMs={data.totals.activeMs}
            onSelectApp={onSelectApp}
          />

          {/* 本月构成 */}
          <article className="st-card">
            <div className="st-card__head">
              <h3 className="st-card__title">{isZh ? '本月构成' : 'Monthly Breakdown'}</h3>
              <span className="st-card__meta cn-numeric">{Math.round(data.focusPct)}%</span>
            </div>
            <div className="st-today-bar__track" style={{ height: 10 }}>
              {(['flow', 'create', 'browse', 'distract'] as const).map((sg) => {
                const key = `${sg}Ms` as const;
                const val = data.totals[key];
                const pct = data.totals.activeMs > 0 ? (val / data.totals.activeMs) * 100 : 0;
                return pct > 0 ? (
                  <span
                    key={sg}
                    className="st-today-bar__seg"
                    style={{ width: `${pct}%`, background: stageColorVar(sg) }}
                  />
                ) : null;
              })}
            </div>
            <div className="st-stage-legend" style={{ marginTop: 0 }}>
              {(['flow', 'create', 'browse', 'distract'] as const).map((sg) => {
                const key = `${sg}Ms` as const;
                return (
                  <div key={sg} className="st-legend-item">
                    <span className="st-legend-dot" style={{ background: stageColorVar(sg) }} />
                    <span className="cn-truncate">{t(`screenTime.stages.${sg}`)}</span>
                    <span className="cn-numeric" style={{ marginLeft: 'auto', color: 'var(--st-ink)' }}>
                      {formatDuration(data.totals[key])}
                    </span>
                  </div>
                );
              })}
            </div>

            {monthInsights.leadApps.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5, paddingTop: 6, borderTop: '0.5px solid var(--st-line)' }}>
                <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--st-ink-3)' }}>
                  {isZh ? '每日最常用' : 'Most Used by Day'}
                </span>
                {monthInsights.leadApps.map((a) => (
                  <div key={a.name} className="st-drifty__leg-row">
                    <span className="cn-truncate st-sensitive">{a.name}</span>
                    <strong className="cn-numeric">
                      {a.days} {isZh ? '天' : 'd'}
                    </strong>
                  </div>
                ))}
              </div>
            )}
          </article>
        </div>
      </section>

      {/* Row 2: 30 日活动曲线（叠加 7 日滚动均线 + 4 周切片） × 星期节律对比 */}
      <section className="st-day-bottom">
        <article className="st-card">
          <div className="st-card__head">
            <h3 className="st-card__title">
              {isZh ? '每日趋势' : 'Daily Trend'}
            </h3>
            <span className="st-card__meta cn-numeric">
              {hoverCurveDay
                ? `${hoverCurveDay.dayKey.slice(5)} · ${formatDuration(hoverCurveDay.totals.activeMs)} (${Math.round(hoverCurveDay.focusPct)}%)`
                : isZh
                  ? '每日 · 7 日均值'
                  : 'Daily · 7d avg'}
            </span>
          </div>
          <MonthActivityCurveSvg
            days={data.days}
            rolling7={monthInsights.rolling7}
            maxActive={maxActive}
            onHover={setHoverCurveDay}
            onSelectDay={openDayView}
          />
        </article>

        <article className="st-card">
          <div className="st-card__head">
            <h3 className="st-card__title">{isZh ? '按星期统计' : 'By Day of Week'}</h3>
            {monthInsights.bestWd && (
              <span
                className="st-stage-chip cn-numeric"
                style={{ background: 'var(--st-flow-soft)', color: 'var(--st-flow)' }}
              >
                {weekdays[monthInsights.bestWd.wd]} {isZh ? '最专注' : 'Best'} · {monthInsights.bestWd.focusPct}%
              </span>
            )}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {monthInsights.wdRows.map((w) => {
              const pct = Math.max(4, Math.round((w.avgMs / monthInsights.maxWdAvg) * 100));
              const isBest = monthInsights.bestWd?.wd === w.wd;
              return (
                <div key={w.wd} style={{ display: 'grid', gridTemplateColumns: '38px 1fr 48px 40px', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: isBest ? 700 : 500, color: isBest ? 'var(--st-flow)' : 'var(--st-ink-2)' }}>
                    {weekdays[w.wd]}
                  </span>
                  <div className="st-bar-track" style={{ height: 8 }}>
                    <div
                      className="st-bar-fill"
                      style={{
                        width: `${w.avgMs > 0 ? pct : 0}%`,
                        background: isBest ? 'var(--st-flow)' : 'var(--st-create)',
                        opacity: w.wd >= 5 ? 0.65 : 0.92,
                      }}
                    />
                  </div>
                  <span className="cn-numeric" style={{ fontSize: 11.5, textAlign: 'right', fontWeight: 600 }}>
                    {w.avgMs > 0 ? formatDuration(w.avgMs) : '—'}
                  </span>
                  <span className="cn-numeric" style={{ fontSize: 11, textAlign: 'right', color: 'var(--st-ink-3)' }}>
                    {w.avgMs > 0 ? `${w.focusPct}%` : ''}
                  </span>
                </div>
              );
            })}
          </div>
        </article>
      </section>

      {/* 底栏：100% 全宽沉浸式应用积木池 */}
      <AppToyboxFooter
        apps={toyboxApps}
        totalMs={data.totals.activeMs}
        periodLabel={
          isZh
            ? `${month} 月`
            : new Date(year, month - 1, 1).toLocaleDateString(i18n.language, { month: 'short' })
        }
        resetKey={`month-${year}-${month}`}
        onSelectApp={onSelectApp}
      />
    </>
  );
}

function MiniTripleRings({
  outer,
  mid,
  inner,
  size = 36,
}: {
  outer: number;
  mid: number;
  inner: number;
  size?: number;
}) {
  const rings = [
    { r: 14, pct: outer, color: 'var(--st-flow)', sw: 3 },
    { r: 10, pct: mid, color: 'var(--st-create)', sw: 2.8 },
    { r: 6.2, pct: inner, color: 'var(--st-good)', sw: 2.6 },
  ];
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" aria-hidden="true" style={{ flex: 'none' }}>
      <g transform="rotate(-90 18 18)">
        {rings.map((ring, idx) => {
          const c = 2 * Math.PI * ring.r;
          return (
            <g key={idx}>
              <circle
                cx="18"
                cy="18"
                r={ring.r}
                fill="none"
                stroke={ring.color}
                strokeOpacity="0.16"
                strokeWidth={ring.sw}
              />
              <circle
                cx="18"
                cy="18"
                r={ring.r}
                fill="none"
                stroke={ring.color}
                strokeWidth={ring.sw}
                strokeLinecap="round"
                strokeDasharray={c}
                strokeDashoffset={c * (1 - Math.max(0, Math.min(1, ring.pct)))}
              />
            </g>
          );
        })}
      </g>
    </svg>
  );
}

function MonthActivityCurveSvg({
  days,
  rolling7,
  maxActive,
  onHover,
  onSelectDay,
}: {
  days: MonthDayCell[];
  rolling7: number[];
  maxActive: number;
  onHover: (cell: MonthDayCell | null) => void;
  onSelectDay: (dayKey: string) => void;
}) {
  const W = 520;
  const H = 152;
  const padL = 8;
  const padR = 8;
  const padT = 14;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const n = Math.max(1, days.length);
  const colW = plotW / n;

  // 7 日滚动均线折线路径
  const linePoints = rolling7
    .map((v, i) => {
      const x = padL + (i + 0.5) * colW;
      const y = padT + plotH - (v / maxActive) * plotH;
      return `${i === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(' ');

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      style={{ width: '100%', height: 156, display: 'block' }}
      onMouseLeave={() => onHover(null)}
      role="img"
    >
      {/* 4 周垂直虚线切片 */}
      {[7, 14, 21, 28].map((dIdx) => {
        if (dIdx >= n) return null;
        const x = padL + dIdx * colW;
        return (
          <line
            key={dIdx}
            x1={x}
            y1={padT}
            x2={x}
            y2={padT + plotH}
            stroke="var(--st-line)"
            strokeDasharray="3 3"
          />
        );
      })}

      {/* 每日柱条（总时长浅底 + 专注实色） */}
      {days.map((d, i) => {
        const x = padL + i * colW + colW * 0.18;
        const w = Math.max(4, colW * 0.64);
        const totalH = (d.totals.activeMs / maxActive) * plotH;
        const focusH = ((d.totals.flowMs + d.totals.createMs) / maxActive) * plotH;
        return (
          <g
            key={d.dayKey}
            style={{ cursor: 'pointer' }}
            onMouseEnter={() => onHover(d)}
            onClick={() => onSelectDay(d.dayKey)}
          >
            <rect
              x={padL + i * colW}
              y={padT}
              width={colW}
              height={plotH}
              fill="transparent"
            />
            {totalH > 0 && (
              <rect
                x={x}
                y={padT + plotH - totalH}
                width={w}
                height={Math.max(2, totalH)}
                rx={2.5}
                fill="var(--st-create)"
                fillOpacity="0.28"
              />
            )}
            {focusH > 0 && (
              <rect
                x={x}
                y={padT + plotH - focusH}
                width={w}
                height={Math.max(2, focusH)}
                rx={2.5}
                fill="var(--st-flow)"
                fillOpacity="0.82"
              />
            )}
            {(d.day === 1 || d.day % 5 === 0 || d.day === n) && (
              <text
                x={padL + (i + 0.5) * colW}
                y={H - 5}
                textAnchor="middle"
                fontSize="9.5"
                fill="var(--st-ink-3)"
                className="cn-numeric"
              >
                {d.day}
              </text>
            )}
          </g>
        );
      })}

      {/* 7 日滚动均线 */}
      {rolling7.length > 1 && (
        <path
          d={linePoints}
          fill="none"
          stroke="var(--st-flow)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          style={{ pointerEvents: 'none' }}
        />
      )}
    </svg>
  );
}
