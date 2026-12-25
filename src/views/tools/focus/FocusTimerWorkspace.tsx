// 任务绑定专注计时器工作台（面包屑 + 准备态/运行态 + 历史记录与原地复盘下钻）。

import './focus-timer.css';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronLeft, ChevronRight, Pause, PictureInPicture2, Play, Plus, RotateCcw } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { focus } from '@/lib/ipc/focus';
import { isMac } from '@/lib/platform';
import { useSettings } from '@/lib/settings';
import type {
  FocusCategory,
  FocusRecentPreset,
  FocusSessionSummary,
  FocusTimerSnapshot,
} from '@/lib/types/focus';
import { Button, Segmented } from '@/ui/controls';
import { notify } from '@/ui/host';

import { FocusInsightsTab } from './FocusInsightsTab';
import { FocusReviewView } from './FocusReviewView';
import { FocusSettingsPopover } from './FocusSettingsPopover';
import { FocusSetupCard, type FocusStartPayload } from './FocusSetupCard';
import {
  formatCompactDuration,
  formatSessionDayTime,
  formatSnapshotClock,
  resolveCategoryPath,
  resolveFocusLabel,
} from './focusUtils';

export interface FocusTimerWorkspaceProps {
  initialReviewSessionId?: string | null;
  routeSeq?: number;
  onClearReview?: () => void;
  onBackToHub: () => void;
}

export function FocusTimerWorkspace({
  initialReviewSessionId = null,
  routeSeq = 0,
  onClearReview,
  onBackToHub,
}: FocusTimerWorkspaceProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const settings = useSettings();

  const [tab, setTab] = useState<'timer' | 'history' | 'insights'>('timer');
  const [inspectSession, setInspectSession] = useState<{
    sessionId: string;
    label: string;
  } | null>(() => (initialReviewSessionId ? { sessionId: initialReviewSessionId, label: '' } : null));
  const [historyFilterCatId, setHistoryFilterCatId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setInspectSession((cur) => {
      if (!initialReviewSessionId) return null;
      if (cur?.sessionId === initialReviewSessionId) return cur;
      return { sessionId: initialReviewSessionId, label: '' };
    });
  }, [initialReviewSessionId, routeSeq]);

  const snapQuery = useQuery<FocusTimerSnapshot>({ queryKey: ['focus-snapshot'], queryFn: focus.snapshot });
  const categoriesQuery = useQuery<FocusCategory[]>({
    queryKey: ['focus-categories'],
    queryFn: () => focus.listCategories(),
  });
  const presetsQuery = useQuery<FocusRecentPreset[]>({
    queryKey: ['focus-recent-presets'],
    queryFn: () => focus.recentPresets(6),
  });
  const sessionsQuery = useQuery<FocusSessionSummary[]>({
    queryKey: ['focus-recent-sessions', historyFilterCatId],
    queryFn: () => focus.recentSessions({ limit: 30, categoryId: historyFilterCatId }),
  });

  useEvent('focus-timer-state', (next) => {
    qc.setQueryData(['focus-snapshot'], next);
    setNowMs(Date.now());
  });
  useEvent('focus-session-saved', () => {
    void qc.invalidateQueries({ queryKey: ['focus-recent-sessions'] });
    void qc.invalidateQueries({ queryKey: ['focus-recent-presets'] });
    void qc.invalidateQueries({ queryKey: ['focus-insights'] });
  });
  useEvent('focus-categories-changed', () => {
    void qc.invalidateQueries({ queryKey: ['focus-categories'] });
    void qc.invalidateQueries({ queryKey: ['focus-insights'] });
    void qc.invalidateQueries({ queryKey: ['focus-recent-sessions'] });
    void qc.invalidateQueries({ queryKey: ['focus-review'] });
  });

  const snap = snapQuery.data ?? null;
  const isActive = Boolean(snap?.active);
  const isRunning = Boolean(snap?.active && snap.status === 'running');

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      if (!document.hidden) setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  const categories = useMemo(() => categoriesQuery.data ?? [], [categoriesQuery.data]);
  const majorCategories = useMemo(
    () => categories.filter((c) => !c.archived && c.parentId === null),
    [categories],
  );

  useEffect(() => {
    if (categories.length === 0 || !historyFilterCatId) return;
    if (!majorCategories.some((c) => c.id === historyFilterCatId)) {
      setHistoryFilterCatId(null);
    }
  }, [categories.length, majorCategories, historyFilterCatId]);

  const closeReview = () => {
    setInspectSession(null);
    onClearReview?.();
  };

  const handleStart = async (payload: FocusStartPayload) => {
    if (busy) return;
    setBusy('start');
    try {
      const next = await focus.start({
        mode: payload.mode,
        targetMs: payload.targetMs,
        categoryId: payload.categoryId,
        subcategoryId: payload.subcategoryId,
        taskTitle: payload.taskTitle.trim() || null,
      });
      qc.setQueryData(['focus-snapshot'], next);
      closeReview();
      setTab('timer');
      void qc.invalidateQueries({ queryKey: ['focus-recent-presets'] });
    } catch (err) {
      notify.error(err);
    } finally {
      setBusy(null);
    }
  };

  const handleTogglePause = async () => {
    if (!snap || busy) return;
    setBusy('toggle');
    try {
      qc.setQueryData(['focus-snapshot'], snap.status === 'running' ? await focus.pause() : await focus.resume());
    } catch (err) {
      notify.error(err);
    } finally {
      setBusy(null);
    }
  };

  const handleResume = async () => {
    if (!snap || busy) return;
    setBusy('resume');
    try {
      qc.setQueryData(['focus-snapshot'], await focus.resume());
    } catch (err) {
      notify.error(err);
    } finally {
      setBusy(null);
    }
  };

  const handleToggleWidgetPopout = async () => {
    if (!snap || busy) return;
    setBusy('widget-popout');
    try {
      const nextSnap = await focus.toggleWidgetPopout();
      qc.setQueryData(['focus-snapshot'], nextSnap);
    } catch (err) {
      notify.error(err);
    } finally {
      setBusy(null);
    }
  };

  const handleExtend = async () => {
    if (busy) return;
    setBusy('extend');
    try {
      qc.setQueryData(['focus-snapshot'], await focus.extend(5 * 60_000));
    } catch (err) {
      notify.error(err);
    } finally {
      setBusy(null);
    }
  };

  const handleFinish = async () => {
    if (!snap || busy) return;
    const prevLabel = resolveFocusLabel(snap, t('focus.quickFocus'));
    setBusy('finish');
    try {
      const res = await focus.finish(false);
      qc.setQueryData(['focus-snapshot'], await focus.snapshot());
      void qc.invalidateQueries({ queryKey: ['focus-recent-sessions'] });
      void qc.invalidateQueries({ queryKey: ['focus-recent-presets'] });
      void qc.invalidateQueries({ queryKey: ['focus-insights'] });
      if (res.discardedShort) {
        notify.info(t('focus.discardedShort'));
      } else if (res.saved && res.sessionId) {
        if (res.review) qc.setQueryData(['focus-review', res.sessionId], res.review);
        setInspectSession({ sessionId: res.sessionId, label: prevLabel });
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setBusy(null);
    }
  };

  const handleUndoAutoPause = async () => {
    const undo = snap?.autoPausePendingUndo;
    if (!snap?.sessionId || !undo || busy) return;
    setBusy('undo-auto');
    try {
      const scope = Date.now() - undo.triggeredAtMs <= 60_000 ? 'full_span' : 'retro_only';
      const next = await focus.undoAutoPause(snap.sessionId, undo.undoToken, scope);
      qc.setQueryData(['focus-snapshot'], next);
      void qc.invalidateQueries({ queryKey: ['focus-review', snap.sessionId] });
      void qc.invalidateQueries({ queryKey: ['focus-insights'] });
      notify.success(t('focus.restoredFocusToast'));
    } catch (err) {
      notify.error(err);
    } finally {
      setBusy(null);
    }
  };

  const openSessionReview = (row: FocusSessionSummary) =>
    setInspectSession({
      sessionId: row.id,
      label: resolveFocusLabel(row, t('focus.quickFocus')),
    });

  const liveClock = snap && isActive ? formatSnapshotClock(snap, nowMs) : null;
  const presets = presetsQuery.data ?? [];
  const sessions = sessionsQuery.data ?? [];

  const displayMode = settings?.focus?.displayMode ?? 'auto';
  const islandEnabled = Boolean(settings?.island?.enabled);
  const showWidgetToggle = !isMac && displayMode !== 'none' && displayMode !== 'island';
  const widgetLabel =
    displayMode === 'auto' && islandEnabled
      ? snap?.widgetVisible
        ? t('focus.widget.dockToIsland')
        : t('focus.widget.popOut')
      : snap?.widgetVisible
        ? t('focus.widget.hide')
        : t('focus.widget.show');

  const pendingUndo = snap?.autoPausePendingUndo ?? null;
  const canRestoreAutoPause = Boolean(
    pendingUndo && pendingUndo.reason === 'auto_static_5m' && pendingUndo.retroMs >= 30_000,
  );
  const showAutoPauseBanner = Boolean(
    snap && (snap.status === 'auto_paused' || (pendingUndo && (snap.status !== 'running' || canRestoreAutoPause))),
  );
  const autoPauseBannerText = (() => {
    switch (pendingUndo?.reason) {
      case 'screen_locked':
        return t('focus.autoPauseReasonLocked');
      case 'system_sleep':
        return t('focus.autoPauseReasonSleep');
      case 'app_restart':
        return t('focus.autoPauseReasonRestart');
      default:
        return t('focus.autoPauseReasonStatic');
    }
  })();

  return (
    <div className="page fc-page">
      <div className="page__head fc-head">
        <div className="fc-crumb">
          <button
            type="button"
            className="fc-crumb__back"
            onClick={() => (inspectSession ? closeReview() : onBackToHub())}
          >
            <ChevronLeft size={15} strokeWidth={1.75} />
            <span>{inspectSession ? t('focus.title') : t('tools.hub.title')}</span>
          </button>
          <span className="fc-crumb__sep" aria-hidden="true">/</span>
          <h1 className="fc-crumb__current">
            {inspectSession ? inspectSession.label || t('focus.reviewTitle') : t('focus.title')}
          </h1>
        </div>
        <span className="page__spacer" />
        <div className="fc-head__right">
          {!inspectSession && (
            <Segmented
              aria-label={t('focus.title')}
              value={tab}
              onChange={setTab}
              options={[
                { value: 'timer', label: t('focus.tabTimer') },
                { value: 'history', label: t('focus.tabHistory') },
                { value: 'insights', label: t('focus.tabInsights') },
              ]}
            />
          )}
          <FocusSettingsPopover />
        </div>
      </div>

      <div className="page__body fc-body">
        <div className="fc-stage">
          {inspectSession ? (
            <FocusReviewView
              sessionId={inspectSession.sessionId}
              live={false}
              onSessionMutated={() => void qc.invalidateQueries({ queryKey: ['focus-insights'] })}
            />
          ) : tab === 'insights' ? (
            <FocusInsightsTab categories={categories} />
          ) : tab === 'history' ? (
            <section className="fc-history-page">
              {majorCategories.length > 0 && (
                <div className="fc-cats__row">
                  <button
                    type="button"
                    className="fc-chip"
                    aria-pressed={historyFilterCatId === null}
                    data-active={historyFilterCatId === null || undefined}
                    onClick={() => setHistoryFilterCatId(null)}
                  >
                    {t('focus.allCategories')}
                  </button>
                  {majorCategories.map((cat) => (
                    <button
                      key={cat.id}
                      type="button"
                      className="fc-chip"
                      aria-pressed={historyFilterCatId === cat.id}
                      data-active={historyFilterCatId === cat.id || undefined}
                      onClick={() => setHistoryFilterCatId((cur) => (cur === cat.id ? null : cat.id))}
                    >
                      <span className="fc-chip__dot" style={{ background: cat.color }} aria-hidden="true" />
                      <span>{cat.name}</span>
                    </button>
                  ))}
                </div>
              )}
              <div className="set-card">
                {sessionsQuery.isError ? (
                  <div className="fc-error-card" role="alert">
                    <div className="fc-diag-empty">{t('focus.historyLoadError')}</div>
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={sessionsQuery.isFetching}
                      onClick={() => void sessionsQuery.refetch()}
                    >
                      {t('common.retry')}
                    </Button>
                  </div>
                ) : sessionsQuery.isPending ? (
                  <div className="fc-review-loading">
                    <div className="fc-skeleton-line" style={{ width: '48%' }} />
                    <div className="fc-skeleton-line" style={{ width: '72%' }} />
                  </div>
                ) : sessions.length === 0 ? (
                  <div className="fc-diag-empty">{t('focus.historyEmpty')}</div>
                ) : (
                  sessions.map((row) => (
                    <SessionHistoryRow
                      key={row.id}
                      row={row}
                      fallbackTitle={t('focus.quickFocus')}
                      onOpen={openSessionReview}
                    />
                  ))
                )}
              </div>
            </section>
          ) : isActive && snap ? (
            <>
              <div className="set-card fc-active-hero">
                <div className="fc-active-hero__top">
                  <span
                    className="fc-chip__dot"
                    style={{ background: snap.categoryColor || 'var(--cn-accent)' }}
                    aria-hidden="true"
                  />
                  <span className="fc-active-hero__title">
                    {resolveFocusLabel(snap, t('focus.quickFocus'))}
                  </span>
                  {snap.distracted && snap.currentDistractApp && (
                    <span className="fc-status-pill fc-status-pill--warn">
                      {t('focus.statusDistracted', { app: snap.currentDistractApp })}
                    </span>
                  )}
                  {snap.status === 'paused' && <span className="fc-status-pill">{t('focus.statusPaused')}</span>}
                  {snap.status === 'auto_paused' && (
                    <span className="fc-status-pill fc-status-pill--warn">{t('focus.statusAutoPaused')}</span>
                  )}
                  {liveClock?.overtime && (
                    <span className="fc-status-pill fc-status-pill--ok">{t('focus.statusOvertime')}</span>
                  )}
                  <span className="fc-active-hero__spacer" />
                  {showWidgetToggle && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={PictureInPicture2}
                      className="fc-widget-btn"
                      aria-pressed={snap.widgetVisible}
                      data-popped={snap.widgetVisible || undefined}
                      loading={busy === 'widget-popout'}
                      onClick={() => void handleToggleWidgetPopout()}
                    >
                      {widgetLabel}
                    </Button>
                  )}
                </div>

                <div className="fc-active-hero__main">
                  <div
                    className="fc-clock fc-clock--live cn-numeric"
                    data-overtime={liveClock?.overtime || undefined}
                    data-paused={snap.status !== 'running' || undefined}
                  >
                    {liveClock?.text ?? '00:00'}
                  </div>
                  <div className="fc-active-hero__actions">
                    <Button
                      size="md"
                      variant="secondary"
                      icon={snap.status === 'running' ? Pause : Play}
                      loading={busy === 'toggle'}
                      onClick={() => void handleTogglePause()}
                    >
                      {snap.status === 'running' ? t('focus.pause') : t('focus.resume')}
                    </Button>
                    {snap.mode === 'countdown' && (
                      <Button
                        size="md"
                        variant="secondary"
                        icon={Plus}
                        loading={busy === 'extend'}
                        onClick={() => void handleExtend()}
                      >
                        {t('focus.extend5m')}
                      </Button>
                    )}
                    <Button
                      size="md"
                      variant="primary"
                      icon={Check}
                      loading={busy === 'finish'}
                      onClick={() => void handleFinish()}
                    >
                      {t('focus.finishReview')}
                    </Button>
                  </div>
                </div>

                {showAutoPauseBanner && (
                  <div className="fc-recovery-strip">
                    <span className="fc-recovery-strip__text">{autoPauseBannerText}</span>
                    <div className="fc-recovery-strip__actions">
                      {snap.status !== 'running' && (
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={Play}
                          loading={busy === 'resume'}
                          onClick={() => void handleResume()}
                        >
                          {t('focus.resumeTimer')}
                        </Button>
                      )}
                      {canRestoreAutoPause && pendingUndo && (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={RotateCcw}
                          loading={busy === 'undo-auto'}
                          onClick={() => void handleUndoAutoPause()}
                        >
                          {t('focus.autoPauseRestore', {
                            mins: Math.round(pendingUndo.retroMs / 60_000),
                          })}
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {snap.sessionId && (
                <FocusReviewView
                  sessionId={snap.sessionId}
                  live={true}
                  snapshot={snap}
                  onSessionMutated={() => void qc.invalidateQueries({ queryKey: ['focus-insights'] })}
                />
              )}
            </>
          ) : (
            <>
              <FocusSetupCard
                categories={categories}
                presets={presets}
                busy={busy === 'start'}
                onStart={(payload) => void handleStart(payload)}
                onCategoriesChanged={() => void qc.invalidateQueries({ queryKey: ['focus-categories'] })}
              />
              {sessions.length > 0 && (
                <section className="set-group fc-history-sec">
                  <h2 className="set-group__title">{t('focus.tabHistory')}</h2>
                  <div className="set-card">
                    {sessions.slice(0, 6).map((row) => (
                      <SessionHistoryRow
                        key={row.id}
                        row={row}
                        fallbackTitle={t('focus.quickFocus')}
                        onOpen={openSessionReview}
                      />
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function SessionHistoryRow({
  row,
  fallbackTitle,
  onOpen,
}: {
  row: FocusSessionSummary;
  fallbackTitle: string;
  onOpen: (row: FocusSessionSummary) => void;
}) {
  const { t } = useTranslation();
  const label = resolveFocusLabel(row, fallbackTitle);
  const catPath = resolveCategoryPath(row.categoryName, row.subcategoryName);
  const trimmedTitle = row.taskTitle?.trim() ?? '';
  const showSubPath = Boolean(trimmedTitle && catPath && trimmedTitle !== catPath);
  const ratePct = Math.round(Math.max(0, Math.min(1, row.focusRate)) * 100);

  return (
    <button type="button" className="fc-hist-row" onClick={() => onOpen(row)}>
      <span
        className="fc-chip__dot"
        style={{ background: row.categoryColor || 'var(--cn-accent)' }}
        aria-hidden="true"
      />
      <span className="fc-hist-row__main">
        <span className="fc-hist-row__title">{label}</span>
        {showSubPath && <span className="fc-hist-row__cat">{catPath}</span>}
      </span>
      <span className="fc-hist-row__time cn-numeric">{formatSessionDayTime(row.startedAtMs)}</span>
      <span className="fc-hist-row__dur cn-numeric">{formatCompactDuration(row.netFocusMs)}</span>
      <span className="fc-hist-row__rate cn-numeric">{t('focus.rateShort', { pct: ratePct })}</span>
      <ChevronRight size={14} strokeWidth={1.75} className="fc-hist-row__chev" aria-hidden="true" />
    </button>
  );
}
