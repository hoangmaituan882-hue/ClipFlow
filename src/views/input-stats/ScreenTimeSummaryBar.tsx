// Apple Screen Time（屏幕使用时间）风格顶部高密度总览卡：
// 左侧：周期活跃时长大字 KPI + 同比涨跌胶囊 + 4 项紧凑等宽指标（敲击 / 手腕位移 / 快捷键 / 点击）；
// 右侧：标志性「多色语义分类堆叠占比条」（Top 3 应用 + 其他），点击任意图例胶囊即刻联动过滤整页报告。

import { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import type { InputRange, InputReport } from '@/lib/types';

import { calcDeltaPercent, formatCompactCount, formatWristDistance } from './tklLayout';

interface ScreenTimeSummaryBarProps {
  report: InputReport;
  range: InputRange;
  selectedAppId: string | null;
  onSelectApp: (appId: string | null) => void;
}

// Apple Screen Time 官方语义色阶（系统蓝 / 青绿 / 暖橙 / 中性灰）
const SEGMENT_COLORS = ['#007aff', '#30b0c7', '#ff9500', '#8e8e93'] as const;

function formatDurationReadable(secs: number, isZh: boolean, isJa: boolean): string {
  const mins = Math.max(0, Math.round(secs / 60));
  if (mins === 0) {
    if (isZh) return '0 分钟';
    if (isJa) return '0 分';
    return '0m';
  }
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) {
    if (isZh) return `${m} 分钟`;
    if (isJa) return `${m} 分`;
    return `${m}m`;
  }
  if (m === 0) {
    if (isZh) return `${h} 小时`;
    if (isJa) return `${h} 時間`;
    return `${h}h`;
  }
  if (isZh) return `${h} 小时 ${m} 分`;
  if (isJa) return `${h} 時間 ${m} 分`;
  return `${h}h ${m}m`;
}

export const ScreenTimeSummaryBar = memo(function ScreenTimeSummaryBar({
  report,
  range,
  selectedAppId,
  onSelectApp,
}: ScreenTimeSummaryBarProps) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const isJa = i18n.language.startsWith('ja');

  const deltaPct = calcDeltaPercent(report.totalKeystrokes, report.prevKeystrokes);
  const wrist = formatWristDistance(report.totalMouseMeters);
  const totalClicks =
    report.totalLeftClicks + report.totalRightClicks + report.totalMiddleClicks;

  const periodHeading =
    range === 'day'
      ? t('inputStats.screenTimeDay')
      : range === 'week'
        ? t('inputStats.screenTimeWeek')
        : range === 'month'
          ? t('inputStats.screenTimeMonth')
          : t('inputStats.screenTimeAll');

  const compareLabel =
    range === 'day'
      ? t('inputStats.vsYesterday')
      : range === 'week'
        ? t('inputStats.vsLastWeek')
        : range === 'month'
          ? t('inputStats.vsLastMonth')
          : t('inputStats.allTimeSpan');

  // Top 3 应用 + 其他：生成 Apple Screen Time 标志性多色分段占比条
  const segments = useMemo(() => {
    const total = report.apps.reduce((sum, a) => sum + a.keystrokes, 0);
    if (total <= 0) return [];
    const top3 = report.apps.slice(0, 3);
    const topSum = top3.reduce((sum, a) => sum + a.keystrokes, 0);
    const otherKeys = Math.max(0, total - topSum);
    const list: { id: string | null; label: string; pct: number; keys: number; color: string }[] =
      top3.map((a, idx) => ({
        id: a.appId,
        label: a.appName,
        pct: Math.max(2, Math.round((a.keystrokes / total) * 100)),
        keys: a.keystrokes,
        color: SEGMENT_COLORS[idx] ?? SEGMENT_COLORS[3],
      }));
    if (otherKeys > 0) {
      list.push({
        id: null,
        label: t('inputStats.otherApps'),
        pct: Math.max(2, Math.round((otherKeys / total) * 100)),
        keys: otherKeys,
        color: SEGMENT_COLORS[3],
      });
    }
    return list;
  }, [report.apps, t]);

  return (
    <section className="is-st-strip is-stagger-card" style={{ '--is-card-i': 0 } as React.CSSProperties}>
      <div className="is-st-strip__left">
        <div className="is-st-strip__eyebrow">
          <span>{periodHeading}</span>
          {deltaPct !== null && (
            <span className="is-st-delta" data-neg={deltaPct < 0}>
              {deltaPct >= 0 ? `↑ +${deltaPct}%` : `↓ ${deltaPct}%`} · {compareLabel}
            </span>
          )}
        </div>
        <div className="is-st-strip__hero cn-numeric">
          {formatDurationReadable(report.totalActiveSecs, isZh, isJa)}
        </div>
        <div className="is-st-kpis cn-numeric">
          <div className="is-st-kpi">
            <span className="is-st-kpi__label">{t('inputStats.kpiKeystrokes')}</span>
            <strong className="is-st-kpi__val">{report.totalKeystrokes.toLocaleString()}</strong>
          </div>
          <span className="is-st-sep" aria-hidden="true" />
          <div className="is-st-kpi">
            <span className="is-st-kpi__label">{t('inputStats.kpiWrist')}</span>
            <strong className="is-st-kpi__val">
              {wrist.value} <small>{wrist.unit}</small>
            </strong>
          </div>
          <span className="is-st-sep" aria-hidden="true" />
          <div className="is-st-kpi">
            <span className="is-st-kpi__label">{t('inputStats.kpiCombos')}</span>
            <strong className="is-st-kpi__val">{report.comboTotal.toLocaleString()}</strong>
          </div>
          <span className="is-st-sep" aria-hidden="true" />
          <div className="is-st-kpi">
            <span className="is-st-kpi__label">{t('inputStats.kpiClicks')}</span>
            <strong className="is-st-kpi__val">{formatCompactCount(totalClicks)}</strong>
          </div>
        </div>
      </div>

      <div className="is-st-strip__right">
        <div className="is-st-bar-head">
          <span
            className="is-st-bar-title"
            title={
              isZh
                ? '按各应用键鼠敲击次数计算（独立于屏幕时间时长统计与排除表）'
                : 'Share by keystrokes (independent of Screen Time duration and exclusions)'
            }
          >
            {isZh ? '按键占比分布（非屏幕时长）' : 'Keystroke Share (Not Screen Time)'}
          </span>
          <span className="is-st-bar-sub cn-numeric">
            {report.apps.length > 0
              ? t('inputStats.screenTimeAppCount', { count: report.apps.length })
              : t('inputStats.waitingInput')}
          </span>
        </div>

        <div className="is-st-stackbar" role="img" aria-label={t('inputStats.screenTimeBreakdown')}>
          {segments.length > 0 ? (
            segments.map((seg, idx) => (
              <span
                key={seg.id ?? `other-${idx}`}
                className="is-st-stackbar__seg"
                data-dim={selectedAppId !== null && seg.id !== selectedAppId}
                style={{ flexGrow: seg.keys, backgroundColor: seg.color }}
                title={`${seg.label} · ${seg.pct}%`}
              />
            ))
          ) : (
            <span className="is-st-stackbar__empty" />
          )}
        </div>

        <div className="is-st-legends">
          {segments.map((seg, idx) => {
            const clickable = seg.id !== null;
            const active = clickable && selectedAppId === seg.id;
            return (
              <button
                key={seg.id ?? `leg-${idx}`}
                type="button"
                className="is-st-legend"
                data-active={active}
                disabled={!clickable}
                onClick={() => {
                  if (!clickable) return;
                  onSelectApp(active ? null : seg.id);
                }}
              >
                <i className="is-st-legend__dot" style={{ backgroundColor: seg.color }} />
                <span className="is-st-legend__name">{seg.label}</span>
                <span className="is-st-legend__pct cn-numeric">{seg.pct}%</span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
});
