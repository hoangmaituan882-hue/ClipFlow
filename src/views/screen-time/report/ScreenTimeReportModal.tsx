// Echo 风格周期报告弹窗（周报 / 月报 / 年度回响 · 长图 / 卡片双视图 · 隐藏应用隐私分享 · 保存 PNG / 一键复制剪贴板）。

import './report.css';

import { useQuery } from '@tanstack/react-query';
import {
  ChevronLeft,
  ChevronRight,
  Clock3,
  Copy,
  Download,
  Eye,
  EyeOff,
  Keyboard,
  Loader2,
  Moon,
  Mouse,
  Sparkles,
  Sun,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { assetUrl } from '@/lib/platform';
import type { PeriodReportPayload, ReportPeriodKind } from '@/lib/types';
import { notify } from '@/ui/overlays';

import { renderLongReportPng, renderSingleCardPng, type ReportTheme } from './reportCanvasRenderer';
import {
  buildPeriodBars,
  formatDeltaPill,
  formatReportCount,
  formatReportDistance,
  formatReportDuration,
  formatReportDurationParts,
  lastWeekMondayKey,
  maskedAppLabel,
  maskedFocusAppLabel,
  reportDataColor,
  reportDefaultFilename,
  reportKindLabel,
  shortMonthDay,
  stepReportAnchor,
  weekdayShortLabel,
} from './reportFormat';

export function ScreenTimeReportModal({
  open,
  initialKind = 'week',
  initialAnchorDayKey,
  onClose,
}: {
  open: boolean;
  initialKind?: ReportPeriodKind;
  initialAnchorDayKey?: string | null;
  onClose: () => void;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');

  const [kind, setKind] = useState<ReportPeriodKind>(initialKind);
  const [anchor, setAnchor] = useState<string>(() => initialAnchorDayKey || lastWeekMondayKey());
  const [viewMode, setViewMode] = useState<'long' | 'card'>('long');
  const [theme, setTheme] = useState<ReportTheme>(() =>
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
  );
  const [hideApps, setHideApps] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setKind(initialKind);
    if (initialAnchorDayKey) {
      setAnchor(initialAnchorDayKey);
    }
  }, [open, initialKind, initialAnchorDayKey]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const query = useQuery({
    queryKey: ['sr-period-report', kind, anchor],
    queryFn: () => screenRecord.periodReport(kind, anchor),
    enabled: open,
    staleTime: 20_000,
  });

  // 从任意入口（设置页 / 工具栏 / 简洁模式菜单）主动查看上周周报时，自动同步标为本周已阅，避免周一稍后再重复弹窗
  useEffect(() => {
    if (!open || !query.data?.hasData) return;
    if (query.data.kind === 'week' && query.data.startDayKey === lastWeekMondayKey()) {
      void screenRecord.weeklyPromptDismiss(query.data.startDayKey).catch(() => undefined);
    }
  }, [open, query.data]);

  if (!open) return null;

  const report = query.data ?? null;

  const handleSavePng = async (cardIndex?: number) => {
    if (!report || !report.hasData || exporting) return;
    const tag = typeof cardIndex === 'number' ? `save-card-${cardIndex}` : 'save-long';
    setExporting(tag);
    try {
      const bytes =
        typeof cardIndex === 'number'
          ? await renderSingleCardPng(report, cardIndex, { theme, hideApps, isZh })
          : await renderLongReportPng(report, { theme, hideApps, isZh });
      const filename = reportDefaultFilename(
        report,
        typeof cardIndex === 'number' ? 'card' : 'long',
        cardIndex,
      );
      const saved = await screenRecord.saveReportPng(bytes, filename);
      if (saved) {
        notify.success(isZh ? `已保存报告图片：${saved}` : `Saved report PNG: ${saved}`);
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setExporting(null);
    }
  };

  const handleCopyPng = async (cardIndex?: number) => {
    if (!report || !report.hasData || exporting) return;
    const tag = typeof cardIndex === 'number' ? `copy-card-${cardIndex}` : 'copy-long';
    setExporting(tag);
    try {
      const bytes =
        typeof cardIndex === 'number'
          ? await renderSingleCardPng(report, cardIndex, { theme, hideApps, isZh })
          : await renderLongReportPng(report, { theme, hideApps, isZh });
      await screenRecord.copyReportPng(bytes);
      notify.success(isZh ? '已复制高清报告图片到剪贴板，可直接粘贴分享' : 'Copied report PNG to clipboard');
    } catch (err) {
      notify.error(err);
    } finally {
      setExporting(null);
    }
  };

  return (
    <div
      className="sr-rep-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={isZh ? '屏幕时间周期报告' : 'Screen Time Report'}
      onClick={onClose}
    >
      <div
        className="sr-rep-shell"
        data-rep-theme={theme}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="sr-rep-topbar">
          <div className="sr-rep-topbar__group">
            <div className="sr-rep-seg" role="tablist">
              {(['week', 'month', 'year'] as ReportPeriodKind[]).map((k) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={kind === k}
                  className={kind === k ? 'is-on' : ''}
                  onClick={() => setKind(k)}
                >
                  {reportKindLabel(k, isZh)}
                </button>
              ))}
            </div>
            <div className="sr-rep-stepper">
              <button
                type="button"
                className="sr-rep-icon-btn"
                aria-label={isZh ? '上一周期' : 'Previous period'}
                onClick={() => setAnchor((cur) => stepReportAnchor(kind, cur, -1))}
              >
                <ChevronLeft size={15} />
              </button>
              <span className="sr-rep-range-label">{report?.title ?? anchor}</span>
              <button
                type="button"
                className="sr-rep-icon-btn"
                disabled={report ? !report.canGoNext : false}
                aria-label={isZh ? '下一周期' : 'Next period'}
                onClick={() => setAnchor((cur) => stepReportAnchor(kind, cur, 1))}
              >
                <ChevronRight size={15} />
              </button>
            </div>
          </div>

          <div className="sr-rep-topbar__group">
            <div className="sr-rep-seg">
              <button
                type="button"
                className={viewMode === 'long' ? 'is-on' : ''}
                onClick={() => setViewMode('long')}
              >
                {isZh ? '长图' : 'Long'}
              </button>
              <button
                type="button"
                className={viewMode === 'card' ? 'is-on' : ''}
                onClick={() => setViewMode('card')}
              >
                {isZh ? '卡片' : 'Cards'}
              </button>
            </div>

            <button
              type="button"
              className="sr-rep-icon-btn"
              title={theme === 'light' ? (isZh ? '切换深色版式' : 'Dark style') : isZh ? '切换浅色版式' : 'Light style'}
              onClick={() => setTheme((cur) => (cur === 'light' ? 'dark' : 'light'))}
            >
              {theme === 'light' ? <Moon size={14} /> : <Sun size={14} />}
            </button>

            <button
              type="button"
              className={`sr-rep-btn${hideApps ? ' is-active' : ''}`}
              title={isZh ? '分享时隐藏所有应用名与图标，仅保留时长和统计结构' : 'Hide app names and icons when sharing'}
              onClick={() => setHideApps((v) => !v)}
            >
              {hideApps ? <EyeOff size={13} /> : <Eye size={13} />}
              <span>{isZh ? '隐藏应用' : 'Hide Apps'}</span>
            </button>

            {viewMode === 'long' && (
              <>
                <button
                  type="button"
                  className="sr-rep-btn"
                  disabled={!report?.hasData || exporting !== null}
                  onClick={() => void handleCopyPng()}
                >
                  {exporting === 'copy-long' ? <Loader2 size={13} className="ist-spin" /> : <Copy size={13} />}
                  <span>{isZh ? '复制长图' : 'Copy'}</span>
                </button>
                <button
                  type="button"
                  className="sr-rep-btn is-primary"
                  disabled={!report?.hasData || exporting !== null}
                  onClick={() => void handleSavePng()}
                >
                  {exporting === 'save-long' ? <Loader2 size={13} className="ist-spin" /> : <Download size={13} />}
                  <span>{isZh ? '保存长图' : 'Save PNG'}</span>
                </button>
              </>
            )}

            <button type="button" className="sr-rep-icon-btn" aria-label={isZh ? '关闭' : 'Close'} onClick={onClose}>
              <X size={15} />
            </button>
          </div>
        </header>

        <div className="sr-rep-scroll">
          {query.isLoading && !report ? (
            <div style={{ textAlign: 'center', padding: '72px 0', color: 'var(--rep-text-2)' }}>
              <Loader2 size={20} className="ist-spin" style={{ marginBottom: 8 }} />
              <div>{isZh ? '正在整理周期记录…' : 'Building report…'}</div>
            </div>
          ) : !report || !report.hasData ? (
            <div style={{ textAlign: 'center', padding: '72px 16px', color: 'var(--rep-text-2)' }}>
              <Sparkles size={24} style={{ color: 'var(--rep-accent)', marginBottom: 10 }} />
              <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--rep-text)' }}>
                {isZh ? '这一周期还没有屏幕记录' : 'No recorded data for this period'}
              </div>
              <div style={{ fontSize: 12.5, marginTop: 6 }}>
                {isZh ? '试试点击左上角切换上一周或上个月查看历史报告' : 'Try stepping to an earlier period'}
              </div>
            </div>
          ) : viewMode === 'long' ? (
            <LongReportView report={report} hideApps={hideApps} isZh={isZh} />
          ) : (
            <CardsReportView
              report={report}
              hideApps={hideApps}
              isZh={isZh}
              exporting={exporting}
              onCopyCard={(i) => void handleCopyPng(i)}
              onSaveCard={(i) => void handleSavePng(i)}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function LongReportView({
  report,
  hideApps,
  isZh,
}: {
  report: PeriodReportPayload;
  hideApps: boolean;
  isZh: boolean;
}) {
  const dur = formatReportDurationParts(report.totalSecs);
  const deltaPill = formatDeltaPill(report.kind, report.deltaSecs, report.prevTotalSecs, isZh);
  const activeDenom = Math.max(1, report.activeDays);
  const bars = buildPeriodBars(report, isZh, 'long');
  const maxBarSecs = Math.max(3600, ...bars.map((b) => b.secs));
  const maxHour = Math.max(60, ...report.hourly);
  const peakHour = report.hourly.reduce((best, v, i, arr) => (v > (arr[best] ?? 0) ? i : best), 0);
  const quote = hideApps ? report.anonymousSummaryLine : report.summaryLine;

  return (
    <div className="sr-rep-long">
      {/* 封面卡 */}
      <section className="sr-rep-hero">
        <div className="sr-rep-hero__main">
          <span className="sr-rep-hero__eyebrow">
            <Sparkles size={13} />
            <span>ClipFlow · {reportKindLabel(report.kind, isZh)}</span>
          </span>
          <h2 className="sr-rep-hero__title">{report.title}</h2>
          {report.periodOrdinal && (
            <span className="sr-rep-hero__sub">
              {isZh
                ? report.kind === 'week'
                  ? `这是我们一起记录的第 ${report.periodOrdinal} 周`
                  : report.kind === 'month'
                    ? `这是我们一起记录的第 ${report.periodOrdinal} 个月`
                    : `这是我们一起记录的第 ${report.periodOrdinal} 年`
                : `Period #${report.periodOrdinal}`}
            </span>
          )}
          <div className="sr-rep-hero__big">
            {dur.hours > 0 && (
              <>
                <strong>{dur.hours}</strong>
                <span>{isZh ? '小时' : 'h'}</span>
              </>
            )}
            <strong>{dur.minutes}</strong>
            <span>{isZh ? '分' : 'm'}</span>
          </div>
          <div className="sr-rep-hero__pills">
            {deltaPill && <span className="sr-rep-pill is-accent">{deltaPill}</span>}
            {report.totalSecs >= 60 && <span className="sr-rep-pill">{report.screenFunChip}</span>}
          </div>
        </div>
      </section>

      {/* 01 概览 */}
      <section className="sr-rep-sec">
        <div className="sr-rep-sec__head">
          <span className="sr-rep-sec__num">01</span>
          <span className="sr-rep-sec__line" />
          <h3 className="sr-rep-sec__title">{isZh ? '概览' : 'Overview'}</h3>
        </div>
        <div className="sr-rep-kpi-grid">
          <div className="sr-rep-kpi">
            <span className="sr-rep-kpi__label">
              <Clock3 size={12} /> {isZh ? '日均屏幕时间' : 'Daily Avg'}
            </span>
            <div className="sr-rep-kpi__val">
              {(report.dailyAvgSecs / 3600).toFixed(1)}
              <small>{isZh ? '小时' : 'h'}</small>
            </div>
            <span className="sr-rep-kpi__sub">
              {report.busiestDay
                ? isZh
                  ? `最多的一天 ${formatReportDuration(report.busiestDay.secs, true)}`
                  : `Peak ${formatReportDuration(report.busiestDay.secs, false)}`
                : '—'}
            </span>
          </div>
          <div className="sr-rep-kpi">
            <span className="sr-rep-kpi__label">{isZh ? '有记录的天数' : 'Active Days'}</span>
            <div className="sr-rep-kpi__val">
              {report.activeDays}
              <small>/{report.totalDays} {isZh ? '天' : 'd'}</small>
            </div>
            <span className="sr-rep-kpi__sub">
              {report.avgFirstUseHhmm
                ? isZh
                  ? `平均每天 ${report.avgFirstUseHhmm} 开始`
                  : `Avg start ${report.avgFirstUseHhmm}`
                : '—'}
            </span>
          </div>
          <div className="sr-rep-kpi">
            <span className="sr-rep-kpi__label">
              <Keyboard size={12} /> {isZh ? '按键' : 'Keys'}
            </span>
            <div className="sr-rep-kpi__val">
              {formatReportCount(report.input.keys, isZh)}
              {isZh && <small>次</small>}
            </div>
            <span className="sr-rep-kpi__sub">
              {isZh ? `日均 ${formatReportCount(report.input.keys / activeDenom, true)}` : `${formatReportCount(report.input.keys / activeDenom, false)}/day`}
            </span>
          </div>
          <div className="sr-rep-kpi">
            <span className="sr-rep-kpi__label">
              <Mouse size={12} /> {isZh ? '点击' : 'Clicks'}
            </span>
            <div className="sr-rep-kpi__val">
              {formatReportCount(report.input.totalClicks, isZh)}
              {isZh && <small>次</small>}
            </div>
            <span className="sr-rep-kpi__sub">
              {isZh ? `日均 ${formatReportCount(report.input.totalClicks / activeDenom, true)}` : `${formatReportCount(report.input.totalClicks / activeDenom, false)}/day`}
            </span>
          </div>
          <div className="sr-rep-kpi">
            <span className="sr-rep-kpi__label">{isZh ? '鼠标里程' : 'Mouse Distance'}</span>
            <div className="sr-rep-kpi__val">{formatReportDistance(report.input.mouseMm)}</div>
            <span className="sr-rep-kpi__sub">
              {isZh ? `日均 ${formatReportDistance(report.input.mouseMm / activeDenom)}` : `${formatReportDistance(report.input.mouseMm / activeDenom)}/day`}
            </span>
          </div>
          <div className="sr-rep-kpi">
            <span className="sr-rep-kpi__label">{isZh ? '滚轮' : 'Scrolls'}</span>
            <div className="sr-rep-kpi__val">
              {formatReportCount(report.input.scrollTicks, isZh)}
              {isZh && <small>格</small>}
            </div>
            <span className="sr-rep-kpi__sub">
              {isZh ? `日均 ${formatReportCount(report.input.scrollTicks / activeDenom, true)}` : `${formatReportCount(report.input.scrollTicks / activeDenom, false)}/day`}
            </span>
          </div>
        </div>
      </section>

      {/* 02 每一天 / 每个月 */}
      <section className="sr-rep-sec">
        <div className="sr-rep-sec__head">
          <span className="sr-rep-sec__num">02</span>
          <span className="sr-rep-sec__line" />
          <h3 className="sr-rep-sec__title">
            {report.kind === 'year' ? (isZh ? '每个月' : 'Monthly Breakdown') : isZh ? '每一天' : 'Daily Breakdown'}
          </h3>
        </div>
        <div className="sr-rep-card">
          <div className="sr-rep-bars">
            {bars.map((b) => {
              const totalPct = b.secs > 0 ? Math.max(3, (b.secs / maxBarSecs) * 100) : 0;
              return (
                <div
                  key={b.key}
                  className="sr-rep-bar-col"
                  title={`${b.tooltipTitle} · ${formatReportDuration(b.secs, isZh)}`}
                >
                  <div className="sr-rep-bar-stack" style={{ height: `${totalPct}%` }}>
                    {b.perAppSecs.map((sec, idx) =>
                      sec > 0 ? (
                        <span
                          key={idx}
                          style={{
                            flexGrow: sec,
                            background: reportDataColor(idx),
                            minHeight: 2,
                          }}
                        />
                      ) : null,
                    )}
                    {b.otherSecs > 0 && (
                      <span
                        style={{
                          flexGrow: b.otherSecs,
                          background: 'var(--rep-border-strong)',
                          minHeight: 2,
                        }}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="sr-rep-bar-labels">
            {bars.map((b) => (
              <span key={b.key}>{b.showLabel ? b.label : ''}</span>
            ))}
          </div>
          {report.topStackApps.length > 0 && (
            <div className="sr-rep-legend">
              {report.topStackApps.map((app, i) => (
                <span key={app.appId} className="sr-rep-legend__item">
                  <i className="sr-rep-legend__dot" style={{ background: reportDataColor(i) }} />
                  <span>{maskedAppLabel(app, i, hideApps, isZh)}</span>
                </span>
              ))}
              <span className="sr-rep-legend__item">
                <i className="sr-rep-legend__dot" style={{ background: 'var(--rep-border-strong)' }} />
                <span>{isZh ? '其他' : 'Other'}</span>
              </span>
            </div>
          )}
        </div>
      </section>

      {/* 03 一天里的节奏 */}
      <section className="sr-rep-sec">
        <div className="sr-rep-sec__head">
          <span className="sr-rep-sec__num">03</span>
          <span className="sr-rep-sec__line" />
          <h3 className="sr-rep-sec__title">{isZh ? '一天里的节奏' : 'Hourly Rhythm'}</h3>
        </div>
        <div className="sr-rep-card">
          <div className="sr-rep-hourly">
            {report.hourly.map((sec, hr) => {
              const pct = sec > 0 ? Math.max(4, (sec / maxHour) * 100) : 2;
              return (
                <div
                  key={hr}
                  className={`sr-rep-hourly__bar${sec <= 0 ? ' is-zero' : hr === peakHour ? ' is-peak' : ''}`}
                  style={{ height: `${pct}%` }}
                  title={`${String(hr).padStart(2, '0')}:00 · ${formatReportDuration(sec, isZh)}`}
                />
              );
            })}
          </div>
          <div className="sr-rep-hourly__axis">
            <span>00:00</span>
            <span>06:00</span>
            <span>12:00</span>
            <span>18:00</span>
            <span>23:00</span>
          </div>
        </div>
      </section>

      {/* 04 最爱应用 */}
      {report.ranking.length > 0 && (
        <section className="sr-rep-sec">
          <div className="sr-rep-sec__head">
            <span className="sr-rep-sec__num">04</span>
            <span className="sr-rep-sec__line" />
            <h3 className="sr-rep-sec__title">{isZh ? '最爱应用' : 'Top Apps'}</h3>
          </div>
          <div className="sr-rep-card sr-rep-apps">
            {report.ranking.map((app, i) => {
              const color = reportDataColor(i);
              const label = maskedAppLabel(app, i, hideApps, isZh);
              return (
                <div key={app.appId} className="sr-rep-app-row">
                  <span className="sr-rep-app-ico" style={{ background: !hideApps && app.iconRelPath ? 'transparent' : color }}>
                    {!hideApps && app.iconRelPath ? (
                      <img src={assetUrl(app.iconRelPath)} alt="" />
                    ) : hideApps ? (
                      i + 1
                    ) : (
                      app.displayName.slice(0, 1).toUpperCase()
                    )}
                  </span>
                  <div className="sr-rep-app-main">
                    <div className="sr-rep-app-top">
                      <strong>{label}</strong>
                      <span>
                        {formatReportDuration(app.secs, isZh)} · {Math.round(app.sharePct)}%
                      </span>
                    </div>
                    <div className="sr-rep-app-track">
                      <div
                        className="sr-rep-app-fill"
                        style={{ width: `${Math.max(2, app.sharePct)}%`, background: color }}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 05 高光时刻 */}
      {(report.busiestDay || report.latestUse || report.longestFocus) && (
        <section className="sr-rep-sec">
          <div className="sr-rep-sec__head">
            <span className="sr-rep-sec__num">05</span>
            <span className="sr-rep-sec__line" />
            <h3 className="sr-rep-sec__title">{isZh ? '高光时刻' : 'Highlights'}</h3>
          </div>
          <div className="sr-rep-kpi-grid">
            {report.busiestDay && (
              <div className="sr-rep-kpi">
                <span className="sr-rep-kpi__label">{isZh ? '最忙的一天' : 'Busiest Day'}</span>
                <div className="sr-rep-kpi__val">{formatReportDuration(report.busiestDay.secs, isZh)}</div>
                <span className="sr-rep-kpi__sub">
                  {shortMonthDay(report.busiestDay.dayKey)} · {weekdayShortLabel(report.busiestDay.weekday, isZh)}
                </span>
              </div>
            )}
            {report.latestUse && (
              <div className="sr-rep-kpi">
                <span className="sr-rep-kpi__label">{isZh ? '最晚的一次' : 'Latest Session'}</span>
                <div className="sr-rep-kpi__val">{report.latestUse.clockHhmm}</div>
                <span className="sr-rep-kpi__sub">{shortMonthDay(report.latestUse.dayKey)}</span>
              </div>
            )}
            {report.longestFocus && (
              <div className="sr-rep-kpi">
                <span className="sr-rep-kpi__label">{isZh ? '最长一次专注' : 'Longest Focus'}</span>
                <div className="sr-rep-kpi__val">{formatReportDuration(report.longestFocus.secs, isZh)}</div>
                <span className="sr-rep-kpi__sub">
                  {maskedFocusAppLabel(
                    report.longestFocus.appName,
                    report.longestFocus.stage,
                    hideApps,
                    isZh,
                  )}
                </span>
              </div>
            )}
          </div>
        </section>
      )}

      {/* 06 键盘 */}
      {(report.input.keys > 0 || report.input.topShortcuts.length > 0) && (
        <section className="sr-rep-sec">
          <div className="sr-rep-sec__head">
            <span className="sr-rep-sec__num">06</span>
            <span className="sr-rep-sec__line" />
            <h3 className="sr-rep-sec__title">{isZh ? '键盘' : 'Keyboard'}</h3>
          </div>
          <div className="sr-rep-card">
            <div className="sr-rep-kpi__val">
              {formatReportCount(report.input.keys, isZh)}
              <small>{isZh ? '次按键' : 'keystrokes'}</small>
            </div>
            <div style={{ marginTop: 6, fontSize: 13, color: 'var(--rep-text-2)' }}>{report.keysFunLine}</div>
            {report.input.topShortcuts.length > 0 && (
              <div className="sr-rep-keycaps">
                {report.input.topShortcuts.map((s) => (
                  <span key={s.combo} className="sr-rep-keycap">
                    <span>{s.combo}</span>
                    <small>{s.count}</small>
                  </span>
                ))}
              </div>
            )}
          </div>
        </section>
      )}

      {/* 07 鼠标 */}
      {(report.input.mouseMm > 0 || report.input.totalClicks > 0 || report.input.scrollTicks > 0) && (
        <section className="sr-rep-sec">
          <div className="sr-rep-sec__head">
            <span className="sr-rep-sec__num">07</span>
            <span className="sr-rep-sec__line" />
            <h3 className="sr-rep-sec__title">{isZh ? '鼠标' : 'Mouse'}</h3>
          </div>
          <div className="sr-rep-card">
            <div className="sr-rep-kpi-grid" style={{ gap: 12 }}>
              <div>
                <div className="sr-rep-kpi__label">{isZh ? '鼠标里程' : 'Distance'}</div>
                <div className="sr-rep-kpi__val">{formatReportDistance(report.input.mouseMm)}</div>
              </div>
              <div>
                <div className="sr-rep-kpi__label">{isZh ? '点击次数' : 'Clicks'}</div>
                <div className="sr-rep-kpi__val">{formatReportCount(report.input.totalClicks, isZh)}</div>
              </div>
              <div>
                <div className="sr-rep-kpi__label">{isZh ? '滚轮格数' : 'Scrolls'}</div>
                <div className="sr-rep-kpi__val">{formatReportCount(report.input.scrollTicks, isZh)}</div>
              </div>
            </div>
            <div style={{ marginTop: 12, fontSize: 13, color: 'var(--rep-text-2)' }}>
              {report.mouseFunLine} · {report.scrollFunLine}
            </div>
          </div>
        </section>
      )}

      {/* 暖意总结 */}
      <blockquote className="sr-rep-quote" style={{ margin: 0 }}>
        “{quote}”
      </blockquote>
    </div>
  );
}

function CardsReportView({
  report,
  hideApps,
  isZh,
  exporting,
  onCopyCard,
  onSaveCard,
}: {
  report: PeriodReportPayload;
  hideApps: boolean;
  isZh: boolean;
  exporting: string | null;
  onCopyCard: (index: number) => void;
  onSaveCard: (index: number) => void;
}) {
  const deltaPill = formatDeltaPill(report.kind, report.deltaSecs, report.prevTotalSecs, isZh);
  const quote = hideApps ? report.anonymousSummaryLine : report.summaryLine;
  const cardBars = buildPeriodBars(report, isZh, 'card');
  const maxCardBar = Math.max(3600, ...cardBars.map((b) => b.secs));

  const cards = [
    {
      idx: 0,
      hero: true,
      title: isZh ? '总览封面' : 'Cover',
      content: (
        <>
          <div style={{ fontSize: 12.5, color: 'var(--rep-text-2)' }}>
            {isZh ? '这段时间的屏幕陪伴' : 'Total Screen Time'}
          </div>
          <div className="sr-rep-vcard__big">{formatReportDuration(report.totalSecs, isZh)}</div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {deltaPill && <span className="sr-rep-pill is-accent">{deltaPill}</span>}
            <span className="sr-rep-pill">{report.screenFunChip}</span>
          </div>
        </>
      ),
    },
    {
      idx: 1,
      hero: false,
      title: report.kind === 'year' ? (isZh ? '每个月' : 'Monthly') : isZh ? '每一天' : 'Daily',
      content: (
        <>
          <h4 className="sr-rep-vcard__title">
            {report.kind === 'year' ? (isZh ? '每个月的节奏' : 'Monthly Rhythm') : isZh ? '每一天的节奏' : 'Daily Rhythm'}
          </h4>
          <div className="sr-rep-vcard__big">{formatReportDuration(report.dailyAvgSecs, isZh)}</div>
          <div style={{ fontSize: 12, color: 'var(--rep-text-2)' }}>
            {isZh ? `日均 · 共活跃 ${report.activeDays}/${report.totalDays} 天` : `Daily avg · ${report.activeDays}/${report.totalDays} days`}
          </div>
          {cardBars.length > 0 && (
            <div className="sr-rep-vcard__bars">
              {cardBars.map((b) => {
                const pct = b.secs > 0 ? Math.max(6, (b.secs / maxCardBar) * 100) : 0;
                return (
                  <div
                    key={b.key}
                    className="sr-rep-vcard__bar-col"
                    title={`${b.tooltipTitle} · ${formatReportDuration(b.secs, isZh)}`}
                  >
                    <div className="sr-rep-vcard__bar-stack" style={{ height: `${pct * 0.78}%` }}>
                      {b.perAppSecs.map((sec, ai) =>
                        sec > 0 ? (
                          <span key={ai} style={{ flexGrow: sec, background: reportDataColor(ai), minHeight: 1.5 }} />
                        ) : null,
                      )}
                      {b.otherSecs > 0 && (
                        <span style={{ flexGrow: b.otherSecs, background: 'var(--rep-border-strong)', minHeight: 1.5 }} />
                      )}
                    </div>
                    <span className="sr-rep-vcard__bar-lbl">{b.showLabel ? b.label : ''}</span>
                  </div>
                );
              })}
            </div>
          )}
        </>
      ),
    },
    {
      idx: 2,
      hero: false,
      title: isZh ? '最爱应用' : 'Top Apps',
      content: (
        <>
          <h4 className="sr-rep-vcard__title">{isZh ? '最常相伴的应用' : 'Top Apps'}</h4>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {report.ranking.slice(0, 4).map((a, i) => (
              <div key={a.appId} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5 }}>
                <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 130 }}>
                  {maskedAppLabel(a, i, hideApps, isZh)}
                </span>
                <span style={{ color: 'var(--rep-text-2)', fontVariantNumeric: 'tabular-nums' }}>
                  {formatReportDuration(a.secs, isZh)}
                </span>
              </div>
            ))}
          </div>
        </>
      ),
    },
    {
      idx: 3,
      hero: false,
      title: isZh ? '高光时刻' : 'Highlights',
      content: (
        <>
          <h4 className="sr-rep-vcard__title">{isZh ? '高光时刻' : 'Highlights'}</h4>
          {report.busiestDay && (
            <div style={{ fontSize: 12.5 }}>
              <span style={{ color: 'var(--rep-text-2)' }}>{isZh ? '最忙一天：' : 'Busiest: '}</span>
              <strong>{formatReportDuration(report.busiestDay.secs, isZh)}</strong>
            </div>
          )}
          {report.longestFocus && (
            <div style={{ fontSize: 12.5 }}>
              <span style={{ color: 'var(--rep-text-2)' }}>{isZh ? '最长专注：' : 'Focus: '}</span>
              <strong>{formatReportDuration(report.longestFocus.secs, isZh)}</strong>
            </div>
          )}
          {report.latestUse && (
            <div style={{ fontSize: 12.5 }}>
              <span style={{ color: 'var(--rep-text-2)' }}>{isZh ? '最晚时刻：' : 'Latest: '}</span>
              <strong>{report.latestUse.clockHhmm}</strong>
            </div>
          )}
        </>
      ),
    },
    {
      idx: 4,
      hero: false,
      title: isZh ? '键鼠印记' : 'Input',
      content: (
        <>
          <h4 className="sr-rep-vcard__title">{isZh ? '键盘与鼠标' : 'Keyboard & Mouse'}</h4>
          <div className="sr-rep-vcard__big">{formatReportCount(report.input.keys, isZh)}</div>
          <div style={{ fontSize: 12.5, color: 'var(--rep-text-2)' }}>{report.keysFunLine}</div>
          <div style={{ fontSize: 12.5, color: 'var(--rep-text-2)' }}>{report.mouseFunLine}</div>
        </>
      ),
    },
    {
      idx: 5,
      hero: true,
      title: isZh ? '总结卡片' : 'Summary',
      content: (
        <>
          <span style={{ fontSize: 34, lineHeight: 1, color: 'var(--rep-accent)', fontWeight: 700 }}>“</span>
          <div style={{ fontSize: 16, fontWeight: 700, lineHeight: 1.5 }}>{quote}</div>
          <div style={{ fontSize: 12, color: 'var(--rep-text-2)' }}>
            {isZh ? '你和电脑的每一天，都值得被记住。' : 'Every day deserves to be remembered.'}
          </div>
        </>
      ),
    },
  ];

  return (
    <div className="sr-rep-cards-grid">
      {cards.map((c) => (
        <article key={c.idx} className={`sr-rep-vcard${c.hero ? ' is-hero' : ''}`}>
          <div className="sr-rep-vcard__head">
            <strong>0{c.idx + 1} · {c.title}</strong>
            <span>{report.title}</span>
          </div>
          <div className="sr-rep-vcard__body">{c.content}</div>
          <div className="sr-rep-vcard__foot">
            <button
              type="button"
              className="sr-rep-btn"
              style={{ height: 26, padding: '0 8px', fontSize: 11.5 }}
              disabled={exporting !== null}
              onClick={() => onCopyCard(c.idx)}
            >
              <Copy size={11.5} />
              <span>{isZh ? '复制' : 'Copy'}</span>
            </button>
            <button
              type="button"
              className="sr-rep-btn is-primary"
              style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
              disabled={exporting !== null}
              onClick={() => onSaveCard(c.idx)}
            >
              <Download size={11.5} />
              <span>PNG</span>
            </button>
          </div>
        </article>
      ))}
    </div>
  );
}
