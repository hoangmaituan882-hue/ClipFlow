// 「输入统计」主窗口可视化报告页（Apple macOS HIG × Braun 精密仪器 Bento 仪表盘）。
// 性能与交互保障：
// - 窗口隐藏/最小化至托盘时自动静默（零后台 IPC 与零 WebView 重绘），切回前台即时刷新；
// - 所有子卡片使用 React.memo + 稳定回调隔离，单键呼吸脉动仅局部重绘键盘卡；
// - 顶部统一筛选清除芯片 + 直达「设置 → 输入统计」快捷入口。

import './input-stats.css';

import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Lock,
  Pause,
  Play,
  RotateCcw,
  Settings as SettingsIcon,
  Shield,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { broadcast, useEvent } from '@/lib/events';
import { inputStats } from '@/lib/ipc';
import { useSettingsStore } from '@/lib/settings';
import type { InputRange, InputReportQuery } from '@/lib/types';
import { DropdownMenu, confirmDialog, notify } from '@/ui/overlays';

import { AppAttributionCard, HotCombosCard, KeyHistogramCard } from './AppAndComboCards';
import { InputStyleQuadrantCard } from './InputStyleQuadrantCard';
import { KeyboardHeatmapCard } from './KeyboardHeatmapCard';
import {
  LongTermCalendarCard,
  MouseDistanceCard,
  PressTimingCard,
} from './MouseAndCadenceCard';
import { PrivacyAppsPopover } from './PrivacyAppsPopover';
import { RadialClock24h } from './RadialClock24h';
import { ScreenTimeSummaryBar } from './ScreenTimeSummaryBar';
import { SlidingTabs } from './SlidingTabs';
import { shiftIsoDay, todayLocalIso } from './tklLayout';

export function InputStatsPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const settings = useSettingsStore((s) => s.settings);
  const updateSettings = useSettingsStore((s) => s.update);

  const cfg = settings?.inputStats ?? {
    enabled: true,
    mouseDpi: 800,
    dailyKeyGoal: 8000,
    ignoreAutoRepeat: true,
    retentionDays: 0,
    excludedApps: [],
    autoAdaptHardware: true,
    selectedKeyboardId: '',
    selectedMouseId: '',
    customKeyboardName: '',
    customMouseName: '',
    keyboardLayout: 'tkl87' as const,
    keyboardFinish: 'silver' as const,
    mouseShape: 'symmetrical' as const,
    mouseFinish: 'obsidian' as const,
  };

  const [range, setRange] = useState<InputRange>('day');
  const [anchorDay, setAnchorDay] = useState<string>(() => todayLocalIso());
  const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
  const [selectedKeyCode, setSelectedKeyCode] = useState<string | null>(null);
  const [hoveredCombo, setHoveredCombo] = useState<string | null>(null);
  const [brushStart, setBrushStart] = useState<string | null>(null);
  const [brushEnd, setBrushEnd] = useState<string | null>(null);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [pulseKeys, setPulseKeys] = useState<Set<string>>(() => new Set());
  const pulseTimerRef = useRef<number | null>(null);

  const today = todayLocalIso();
  const isViewingToday = anchorDay === today;
  const hasAnyFilter = Boolean(selectedAppId || selectedKeyCode || brushStart || brushEnd);

  const changeRange = useCallback((next: InputRange) => {
    setRange(next);
    setBrushStart(null);
    setBrushEnd(null);
  }, []);

  const stepAnchor = useCallback(
    (dir: -1 | 1) => {
      const delta = range === 'day' ? 1 : range === 'week' ? 7 : 30;
      const next = shiftIsoDay(anchorDay, dir * delta);
      if (dir > 0 && next > todayLocalIso()) {
        setAnchorDay(todayLocalIso());
      } else {
        setAnchorDay(next);
      }
      setBrushStart(null);
      setBrushEnd(null);
    },
    [anchorDay, range],
  );

  const jumpToDay = useCallback((day: string) => {
    setRange('day');
    setAnchorDay(day);
    setBrushStart(null);
    setBrushEnd(null);
  }, []);

  const clearAllFilters = useCallback(() => {
    setSelectedAppId(null);
    setSelectedKeyCode(null);
    setBrushStart(null);
    setBrushEnd(null);
  }, []);

  const handleBrushChange = useCallback((s: string | null, e: string | null) => {
    setBrushStart(s);
    setBrushEnd(e);
  }, []);

  const handleClearApp = useCallback(() => setSelectedAppId(null), []);
  const handleClearKey = useCallback(() => setSelectedKeyCode(null), []);
  const handleClosePrivacy = useCallback(() => setPrivacyOpen(false), []);

  const handleSelectHour = useCallback(
    (h: number) => {
      if (range !== 'day') return;
      const hs = String(h).padStart(2, '0');
      setBrushStart((curS) => {
        if (curS === hs && brushEnd === hs) {
          setBrushEnd(null);
          return null;
        }
        setBrushEnd(hs);
        return hs;
      });
    },
    [range, brushEnd],
  );

  const queryParams = useMemo<InputReportQuery>(
    () => ({
      range,
      anchorDay,
      appId: selectedAppId,
      brushStart,
      brushEnd,
      mouseDpi: cfg.mouseDpi,
    }),
    [range, anchorDay, selectedAppId, brushStart, brushEnd, cfg.mouseDpi],
  );

  const reportQuery = useQuery({
    queryKey: ['input-stats-report', queryParams],
    queryFn: () => inputStats.report(queryParams),
    placeholderData: keepPreviousData,
  });

  const knownAppsQuery = useQuery({
    queryKey: ['input-stats-known-apps'],
    queryFn: () => inputStats.knownApps(),
    enabled: privacyOpen,
  });

  // 实时心跳刷新（窗口不可见时完全静默，切回前台即刻补拉一次）
  const lastRefreshRef = useRef<number>(0);
  useEvent('input-stats-tick', (tick) => {
    if (document.hidden) return;
    if (tick.recentKeys && tick.recentKeys.length > 0 && isViewingToday) {
      setPulseKeys(new Set(tick.recentKeys));
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
      }
      pulseTimerRef.current = window.setTimeout(() => {
        setPulseKeys(new Set());
        pulseTimerRef.current = null;
      }, 650);
    }

    if (!isViewingToday && range === 'day') return;
    const now = Date.now();
    if (now - lastRefreshRef.current < 4000) return;
    lastRefreshRef.current = now;
    void qc.invalidateQueries({ queryKey: ['input-stats-report'] });
  });

  useEffect(() => {
    const onVisible = () => {
      if (!document.hidden) {
        lastRefreshRef.current = Date.now();
        void qc.invalidateQueries({ queryKey: ['input-stats-report'] });
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      if (pulseTimerRef.current !== null) {
        window.clearTimeout(pulseTimerRef.current);
      }
    };
  }, [qc]);

  // Esc 逐层可回退撤销筛选：键位 → 应用 → 时间刷选
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !privacyOpen) {
        if (selectedKeyCode) setSelectedKeyCode(null);
        else if (selectedAppId) setSelectedAppId(null);
        else if (brushStart || brushEnd) {
          setBrushStart(null);
          setBrushEnd(null);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [privacyOpen, selectedKeyCode, selectedAppId, brushStart, brushEnd]);

  const toggleEnabled = useCallback(() => {
    void updateSettings((d) => {
      d.inputStats.enabled = !d.inputStats.enabled;
    }).catch(notify.error);
  }, [updateSettings]);

  const stepGoal = useCallback(
    (delta: number) => {
      void updateSettings((d) => {
        d.inputStats.dailyKeyGoal = Math.min(
          100_000,
          Math.max(1000, d.inputStats.dailyKeyGoal + delta),
        );
      }).catch(notify.error);
    },
    [updateSettings],
  );

  const commitDpi = useCallback(
    (dpi: number) => {
      void updateSettings((d) => {
        d.inputStats.mouseDpi = Math.min(12_000, Math.max(200, Math.round(dpi)));
      })
        .then(() => qc.invalidateQueries({ queryKey: ['input-stats-report'] }))
        .catch(notify.error);
    },
    [updateSettings, qc],
  );

  const toggleExcludedApp = useCallback(
    (appId: string) => {
      const lower = appId.toLowerCase();
      void updateSettings((d) => {
        const idx = d.inputStats.excludedApps.findIndex((x) => x.toLowerCase() === lower);
        if (idx >= 0) d.inputStats.excludedApps.splice(idx, 1);
        else d.inputStats.excludedApps.push(lower);
      })
        .then(() => qc.invalidateQueries({ queryKey: ['input-stats-known-apps'] }))
        .catch(notify.error);
    },
    [updateSettings, qc],
  );

  const addCustomExcluded = useCallback(
    (exe: string) => {
      const lower = exe.trim().toLowerCase();
      if (!lower) return;
      void updateSettings((d) => {
        if (!d.inputStats.excludedApps.some((x) => x.toLowerCase() === lower)) {
          d.inputStats.excludedApps.push(lower);
        }
      })
        .then(() => qc.invalidateQueries({ queryKey: ['input-stats-known-apps'] }))
        .catch(notify.error);
    },
    [updateSettings, qc],
  );

  const toggleAutoRepeat = useCallback(
    (next: boolean) => {
      void updateSettings((d) => {
        d.inputStats.ignoreAutoRepeat = next;
      }).catch(notify.error);
    },
    [updateSettings],
  );

  const handleExport = (format: 'json' | 'csv') => {
    void inputStats
      .exportReport(queryParams, format)
      .then((savedPath) => {
        if (savedPath) {
          notify.success(t('inputStats.exportSuccess', { format: format.toUpperCase() }));
        }
      })
      .catch(notify.error);
  };

  const handleClear = async () => {
    const ok = await confirmDialog({
      title: t('inputStats.clearConfirmTitle'),
      body: t('inputStats.clearConfirmDesc'),
      confirmLabel: t('inputStats.clearConfirmBtn'),
      danger: true,
    });
    if (!ok) return;
    try {
      await inputStats.clear();
      clearAllFilters();
      await qc.invalidateQueries({ queryKey: ['input-stats-report'] });
      await qc.invalidateQueries({ queryKey: ['input-stats-today'] });
      notify.success(t('inputStats.clearDone'));
    } catch (err) {
      notify.error(err);
    }
  };

  const openInputSettings = () => {
    void broadcast('navigate', 'settings:inputStats');
  };

  const report = reportQuery.data;
  const selectedAppName = useMemo(() => {
    if (!selectedAppId || !report) return null;
    return report.apps.find((a) => a.appId === selectedAppId)?.appName ?? selectedAppId;
  }, [selectedAppId, report]);

  const dateDisplay = useMemo(() => {
    if (!report) return anchorDay;
    if (range === 'day') {
      return anchorDay === today ? `${t('time.today')} · ${anchorDay}` : anchorDay;
    }
    if (range === 'all') {
      return `${report.startDay} → ${report.endDay}`;
    }
    return `${report.startDay.slice(5)} – ${report.endDay.slice(5)}`;
  }, [report, range, anchorDay, today, t]);

  return (
    <div className="is-page">
      <header className="is-topbar">
        <div className="is-topbar__left">
          <h1 className="is-topbar__title">{t('nav.inputStats')}</h1>
          <div className="is-date-nav">
            <button
              type="button"
              className="is-icon-btn"
              disabled={range === 'all'}
              onClick={() => stepAnchor(-1)}
              aria-label={t('inputStats.prevPeriod')}
            >
              <ChevronLeft size={14} strokeWidth={2} />
            </button>
            <span className="is-date-nav__label cn-numeric">{dateDisplay}</span>
            <button
              type="button"
              className="is-icon-btn"
              disabled={range === 'all' || isViewingToday}
              onClick={() => stepAnchor(1)}
              aria-label={t('inputStats.nextPeriod')}
            >
              <ChevronRight size={14} strokeWidth={2} />
            </button>
            {!isViewingToday && range !== 'all' && (
              <button
                type="button"
                className="is-today-btn"
                onClick={() => {
                  setAnchorDay(todayLocalIso());
                  setBrushStart(null);
                  setBrushEnd(null);
                }}
              >
                {t('time.today')}
              </button>
            )}
          </div>
          {hasAnyFilter && (
            <button
              type="button"
              className="is-reset-all-btn"
              onClick={clearAllFilters}
              title={t('inputStats.hintResetFilter')}
            >
              <RotateCcw size={11} strokeWidth={2} />
              <span>{t('inputStats.resetAllFilters')}</span>
            </button>
          )}
        </div>

        <div className="is-topbar__center">
          <SlidingTabs<InputRange>
            value={range}
            onChange={changeRange}
            ariaLabel={t('inputStats.rangeSelector')}
            options={[
              { id: 'day', label: t('inputStats.rangeDay') },
              { id: 'week', label: t('inputStats.rangeWeek') },
              { id: 'month', label: t('inputStats.rangeMonth') },
              { id: 'all', label: t('inputStats.rangeAll') },
            ]}
          />
        </div>

        <div className="is-topbar__right">
          <button
            type="button"
            className="is-status-pill"
            data-on={cfg.enabled}
            onClick={toggleEnabled}
            title={cfg.enabled ? t('inputStats.pauseHint') : t('inputStats.resumeHint')}
          >
            <span className="is-status-pill__dot" />
            {cfg.enabled ? <Pause size={11} strokeWidth={2.2} /> : <Play size={11} strokeWidth={2.2} />}
            <span>{cfg.enabled ? t('inputStats.recording') : t('inputStats.paused')}</span>
          </button>

          <div className="is-privacy-anchor">
            <button
              type="button"
              className="is-tool-btn"
              data-privacy-trigger="true"
              data-active={privacyOpen}
              onClick={() => setPrivacyOpen((o) => !o)}
              title={t('inputStats.privacyTitle')}
            >
              <Shield size={13} strokeWidth={1.8} />
              <span>{t('inputStats.privacyBtn')}</span>
              {cfg.excludedApps.length > 0 && (
                <span className="is-tool-btn__count cn-numeric">{cfg.excludedApps.length}</span>
              )}
            </button>

            <PrivacyAppsPopover
              open={privacyOpen}
              onClose={handleClosePrivacy}
              apps={knownAppsQuery.data ?? []}
              excludedApps={cfg.excludedApps}
              ignoreAutoRepeat={cfg.ignoreAutoRepeat}
              onToggleApp={toggleExcludedApp}
              onAddCustomApp={addCustomExcluded}
              onToggleAutoRepeat={toggleAutoRepeat}
            />
          </div>

          <DropdownMenu
            align="end"
            items={[
              {
                label: t('inputStats.exportCsv'),
                onSelect: () => handleExport('csv'),
              },
              {
                label: t('inputStats.exportJson'),
                onSelect: () => handleExport('json'),
              },
            ]}
          >
            <button
              type="button"
              className="is-icon-btn is-icon-btn--bordered"
              aria-label={t('inputStats.exportBtn')}
              title={t('inputStats.exportBtn')}
            >
              <Download size={13} strokeWidth={1.9} />
            </button>
          </DropdownMenu>

          <button
            type="button"
            className="is-icon-btn is-icon-btn--bordered"
            onClick={openInputSettings}
            aria-label={t('inputStats.openSettings')}
            title={t('inputStats.openSettings')}
          >
            <SettingsIcon size={13} strokeWidth={1.9} />
          </button>

          <button
            type="button"
            className="is-icon-btn is-icon-btn--bordered is-icon-btn--danger"
            onClick={() => void handleClear()}
            aria-label={t('inputStats.clearBtn')}
            title={t('inputStats.clearBtn')}
          >
            <Trash2 size={13} strokeWidth={1.9} />
          </button>
        </div>
      </header>

      <div className="is-scroll">
        {!report ? (
          <div className="is-skeleton-grid" aria-busy="true">
            <div className="is-skel-card is-skel-card--left" />
            <div className="is-skel-card is-skel-card--right" />
            <div className="is-skel-card is-skel-card--wide" />
          </div>
        ) : (
          <div className="is-bento">
            <ScreenTimeSummaryBar
              report={report}
              range={range}
              selectedAppId={selectedAppId}
              onSelectApp={setSelectedAppId}
            />

            <div className="is-row is-row--hero">
              <RadialClock24h
                report={report}
                dailyKeyGoal={cfg.dailyKeyGoal}
                isViewingToday={isViewingToday}
                onStepGoal={stepGoal}
                onJumpToDay={jumpToDay}
                onSelectHour={handleSelectHour}
              />
              <KeyboardHeatmapCard
                report={report}
                layoutPreset={cfg.keyboardLayout ?? 'tkl87'}
                brushStart={brushStart}
                brushEnd={brushEnd}
                onBrushChange={handleBrushChange}
                selectedKeyCode={selectedKeyCode}
                onSelectKey={setSelectedKeyCode}
                selectedAppName={selectedAppName}
                onClearApp={handleClearApp}
                pulseKeys={pulseKeys}
                hoveredCombo={hoveredCombo}
              />
            </div>

            <div className="is-row is-row--triple">
              <AppAttributionCard
                report={report}
                selectedAppId={selectedAppId}
                onSelectApp={setSelectedAppId}
                selectedKeyCode={selectedKeyCode}
                onClearKey={handleClearKey}
                onJumpToDay={jumpToDay}
              />
              <KeyHistogramCard
                report={report}
                selectedKeyCode={selectedKeyCode}
                onSelectKey={setSelectedKeyCode}
              />
              <HotCombosCard
                report={report}
                hoveredCombo={hoveredCombo}
                onHoverCombo={setHoveredCombo}
              />
            </div>

            <div className="is-row is-row--insights">
              <MouseDistanceCard
                report={report}
                mouseDpi={cfg.mouseDpi}
                onCommitDpi={commitDpi}
              />
              <PressTimingCard report={report} />
              <InputStyleQuadrantCard
                report={report}
                selectedAppId={selectedAppId}
                onSelectApp={setSelectedAppId}
              />
            </div>

            <div className="is-row is-row--full">
              <LongTermCalendarCard
                report={report}
                activeDay={anchorDay}
                onJumpToDay={jumpToDay}
              />
            </div>

            <footer className="is-privacy-foot">
              <Lock size={11} strokeWidth={2} />
              <span>{t('inputStats.privacyFootnote')}</span>
            </footer>
          </div>
        )}
      </div>
    </div>
  );
}
