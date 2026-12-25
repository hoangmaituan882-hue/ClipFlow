// 专注计时统一实时 / 事后复盘画布（18px 时间带 + 中途切出排行 + 主要停留画面）。

import './focus-review.css';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronLeft, ChevronRight, Lock, Maximize2, Monitor, RotateCcw, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { focus } from '@/lib/ipc/focus';
import { srThumbUrl } from '@/lib/platform';
import type {
  FocusAwayAppItem,
  FocusReviewReport,
  FocusStayedScreenItem,
  FocusTimelineSegment,
  FocusTimerSnapshot,
} from '@/lib/types/focus';
import { Button, IconButton } from '@/ui/controls';
import { notify } from '@/ui/host';

import { formatClockHm, formatCompactDuration, formatFocusDuration } from './focusUtils';

export interface FocusReviewViewProps {
  sessionId: string;
  live?: boolean;
  snapshot?: FocusTimerSnapshot | null;
  onSessionMutated?: () => void;
}

function coalesceFocusTimeline(raw: FocusTimelineSegment[]): FocusTimelineSegment[] {
  if (raw.length <= 100) return raw;
  const startMs = raw[0]!.startMs;
  const endMs = Math.max(startMs + 1, raw[raw.length - 1]!.endMs);
  const totalMs = Math.max(1, endMs - startMs);
  const tinyMs = totalMs / 80;

  const out: FocusTimelineSegment[] = [];
  for (const seg of raw) {
    const prev = out[out.length - 1];
    const prevDur = prev ? Math.max(0, prev.endMs - prev.startMs) : 0;
    const segDur = Math.max(0, seg.endMs - seg.startMs);
    if (
      prev &&
      prev.kind === 'focus' &&
      seg.kind === 'focus' &&
      seg.startMs <= prev.endMs + 2_000 &&
      (prevDur < tinyMs || segDur < tinyMs) &&
      prevDur + segDur <= tinyMs * 2
    ) {
      const sameApp = Boolean(prev.exeKey && prev.exeKey === seg.exeKey);
      const keepPrevMeta = prevDur >= segDur;
      out[out.length - 1] = {
        ...prev,
        endMs: Math.max(prev.endMs, seg.endMs),
        appName: sameApp ? prev.appName : keepPrevMeta ? prev.appName : seg.appName,
        domain: sameApp ? prev.domain : keepPrevMeta ? prev.domain : seg.domain,
        exeKey: sameApp ? prev.exeKey : keepPrevMeta ? prev.exeKey : seg.exeKey,
        title: sameApp && prev.title === seg.title ? prev.title : null,
      };
    } else {
      out.push(seg);
    }
  }
  return out;
}

export function FocusReviewView({
  sessionId,
  live = false,
  snapshot = null,
  onSessionMutated,
}: FocusReviewViewProps) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language || 'zh-CN';
  const qc = useQueryClient();

  const [hoverPaused, setHoverPaused] = useState(false);
  const [hoveredSegIdx, setHoveredSegIdx] = useState<number | null>(null);
  const [selectedSegIdx, setSelectedSegIdx] = useState<number | null>(null);
  const [awaySort, setAwaySort] = useState<'duration' | 'count'>('duration');
  const [screenIdx, setScreenIdx] = useState(0);
  const [brokenFrameIds, setBrokenFrameIds] = useState<Set<number>>(() => new Set());
  const [zoomScreen, setZoomScreen] = useState<FocusStayedScreenItem | null>(null);
  const [zoomImgError, setZoomImgError] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const zoomCloseBtnRef = useRef<HTMLButtonElement>(null);
  const zoomTriggerRef = useRef<HTMLButtonElement | null>(null);
  const wasZoomOpenRef = useRef(false);

  const reviewQuery = useQuery<FocusReviewReport>({
    queryKey: ['focus-review', sessionId],
    queryFn: () => focus.sessionReview(sessionId),
    refetchInterval: () => (live && !hoverPaused && !document.hidden ? 10_000 : false),
    placeholderData: (prev) => (prev?.sessionId === sessionId ? prev : undefined),
  });
  const report = reviewQuery.data;

  const liveSyncSig = live
    ? `${snapshot?.status ?? ''}|${snapshot?.distracted ? 1 : 0}|${snapshot?.autoPausePendingUndo?.spanId ?? ''}`
    : null;
  const prevLiveSigRef = useRef<string | null>(liveSyncSig);

  useEffect(() => {
    if (!live) {
      prevLiveSigRef.current = null;
      return;
    }
    if (prevLiveSigRef.current !== null && prevLiveSigRef.current !== liveSyncSig) {
      void qc.invalidateQueries({ queryKey: ['focus-review', sessionId] });
    }
    prevLiveSigRef.current = liveSyncSig;
  }, [live, liveSyncSig, qc, sessionId]);

  useEffect(() => {
    setScreenIdx(0);
    setSelectedSegIdx(null);
    setHoveredSegIdx(null);
    setZoomScreen(null);
    setZoomImgError(false);
    setBrokenFrameIds(new Set());
  }, [sessionId]);

  useEffect(() => {
    if (zoomScreen) {
      wasZoomOpenRef.current = true;
      setZoomImgError(false);
      const raf = window.requestAnimationFrame(() => zoomCloseBtnRef.current?.focus());
      const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setZoomScreen(null); };
      window.addEventListener('keydown', onKey);
      return () => {
        window.cancelAnimationFrame(raf);
        window.removeEventListener('keydown', onKey);
      };
    }
    if (wasZoomOpenRef.current) {
      wasZoomOpenRef.current = false;
      if (zoomTriggerRef.current?.isConnected) {
        zoomTriggerRef.current.focus();
      }
      zoomTriggerRef.current = null;
    }
  }, [zoomScreen]);

  const timelineMeta = useMemo(() => {
    const segs = coalesceFocusTimeline(report?.timeline ?? []);
    if (segs.length === 0) return { segs, startMs: 0, endMs: 0, totalMs: 1 };
    const startMs = segs[0]!.startMs;
    const endMs = Math.max(startMs + 1, segs[segs.length - 1]!.endMs);
    return { segs, startMs, endMs, totalMs: Math.max(1, endMs - startMs) };
  }, [report?.timeline]);

  const sortedAwayApps = useMemo(() => {
    const list = report?.awayApps ?? [];
    return [...list].sort((a, b) =>
      awaySort === 'count'
        ? b.visitCount - a.visitCount || b.totalMs - a.totalMs
        : b.totalMs - a.totalMs || b.visitCount - a.visitCount,
    );
  }, [report?.awayApps, awaySort]);

  const maxAwayMs = useMemo(() => Math.max(1, ...sortedAwayApps.map((a) => a.totalMs)), [sortedAwayApps]);
  const stayedScreens = useMemo(() => (report?.stayedScreens ?? []).slice(0, 3), [report?.stayedScreens]);
  const clampedScreenIdx = Math.min(screenIdx, Math.max(0, stayedScreens.length - 1));
  const activeScreen = stayedScreens[clampedScreenIdx] ?? null;

  const activeSegIdx = hoveredSegIdx ?? selectedSegIdx;
  const inspectedSeg = activeSegIdx !== null ? timelineMeta.segs[activeSegIdx] ?? null : null;
  const selectedSeg = selectedSegIdx !== null ? timelineMeta.segs[selectedSegIdx] ?? null : null;

  const segmentKindLabel = (kind: FocusTimelineSegment['kind']) => {
    if (kind === 'focus') return t('focus.segFocus');
    if (kind === 'distract') return t('focus.segDistract');
    if (kind === 'manual_pause') return t('focus.segManualPause');
    return t('focus.segAutoPause');
  };

  const applyUpdatedReport = (next: FocusReviewReport) => {
    qc.setQueryData(['focus-review', sessionId], next);
    void qc.invalidateQueries({ queryKey: ['focus-recent-sessions'] });
    onSessionMutated?.();
  };

  const handleRestoreAutoPause = async (seg: FocusTimelineSegment) => {
    if (busyKey) return;
    setBusyKey('restore-span');
    try {
      if (seg.undoToken) {
        await focus.undoAutoPause(sessionId, seg.undoToken, 'full_span');
        applyUpdatedReport(await focus.sessionReview(sessionId));
      } else if (seg.spanId != null) {
        applyUpdatedReport(await focus.reclassifySpan(sessionId, seg.spanId, true));
      }
      setSelectedSegIdx(null);
      notify.success(t('focus.restoredFocusToast'));
    } catch (err) {
      notify.error(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleMarkAligned = async (matchKind: 'domain' | 'app', pattern: string, key: string) => {
    if (!report || !pattern || busyKey) return;
    setBusyKey(key);
    try {
      const targetCatId = report.subcategoryId ?? report.categoryId;
      const scope: 'session' | 'subcategory' | 'category' = report.subcategoryId
        ? 'subcategory'
        : report.categoryId
          ? 'category'
          : 'session';
      const next = await focus.markAppAligned(sessionId, targetCatId, matchKind, pattern, scope);
      applyUpdatedReport(next);
      if (scope !== 'session' && targetCatId) {
        void qc.invalidateQueries({ queryKey: ['focus-rules', targetCatId] });
      }
      setSelectedSegIdx(null);
      notify.success(t('focus.markedAlignedToast'));
    } catch (err) {
      notify.error(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleAwayNotDistracting = (item: FocusAwayAppItem) =>
    void handleMarkAligned(item.domain ? 'domain' : 'app', item.domain ?? item.exeKey, `away:${item.key}`);

  if (reviewQuery.isError && !report) {
    return (
      <div className="set-card fc-diag-card fc-error-card" role="alert">
        <div className="fc-diag-empty">{t('focus.reviewLoadError')}</div>
        <Button
          size="sm"
          variant="secondary"
          loading={reviewQuery.isFetching}
          onClick={() => void reviewQuery.refetch()}
        >
          {t('common.retry')}
        </Button>
      </div>
    );
  }

  if (!report) {
    return (
      <div className="set-card fc-review-loading">
        <div className="fc-skeleton-line" style={{ width: '36%' }} />
        <div className="fc-skeleton-bar" />
      </div>
    );
  }

  const totalPausedMs = report.pausedMs + report.autoPausedMs;
  const focusRatePct = Math.round(Math.max(0, Math.min(1, report.focusRate)) * 100);
  const activeThumbUrl =
    activeScreen &&
    report.captureEnabled &&
    activeScreen.frameId != null &&
    !activeScreen.isPrivate &&
    !brokenFrameIds.has(activeScreen.frameId)
      ? srThumbUrl(activeScreen.frameId, activeScreen.fileRev, null, 420)
      : undefined;

  return (
    <div
      className="fc-review"
      onMouseEnter={() => setHoverPaused(true)}
      onMouseLeave={() => {
        setHoverPaused(false);
        setHoveredSegIdx(null);
      }}
    >
      <div className="set-card fc-summary">
        <div className="fc-summary__metrics">
          <div className="fc-summary__primary">
            <span className="fc-summary__net cn-numeric">{formatFocusDuration(report.netFocusMs, lang)}</span>
            <span className="fc-summary__net-label">{t('focus.netFocus')}</span>
          </div>
          <div className="fc-summary__stats">
            <div className="fc-stat">
              <span className="fc-stat__val cn-numeric">{focusRatePct}%</span>
              <span className="fc-stat__lbl">{t('focus.focusRate')}</span>
            </div>
            {report.distractedMs > 0 && (
              <div className="fc-stat">
                <span className="fc-stat__val fc-stat__val--warn cn-numeric">
                  {formatCompactDuration(report.distractedMs)}
                </span>
                <span className="fc-stat__lbl">{t('focus.distracted')}</span>
              </div>
            )}
            {totalPausedMs > 0 && (
              <div className="fc-stat">
                <span className="fc-stat__val cn-numeric">
                  {formatCompactDuration(totalPausedMs)}
                  {report.autoPausedMs > 0 && (
                    <span className="fc-stat__sub">
                      {t('focus.inclAutoPause', { dur: formatCompactDuration(report.autoPausedMs) })}
                    </span>
                  )}
                </span>
                <span className="fc-stat__lbl">{t('focus.paused')}</span>
              </div>
            )}
          </div>
        </div>

        <div className="fc-ribbon-wrap">
          <div
            className="fc-ribbon"
            role="group"
            aria-label={t('focus.reviewTitle')}
            data-dense={timelineMeta.segs.length > 80 || undefined}
          >
            {timelineMeta.segs.length === 0 ? (
              <div className="fc-ribbon__empty" />
            ) : (
              timelineMeta.segs.map((seg, idx) => {
                const weight = Math.max(1, seg.endMs - seg.startMs);
                const dimmed = hoveredSegIdx !== null && hoveredSegIdx !== idx;
                const actionable =
                  (seg.kind === 'auto_pause' && (seg.spanId != null || seg.undoToken != null)) ||
                  (seg.kind === 'distract' && Boolean(seg.domain || seg.exeKey));
                return (
                  <button
                    key={`${seg.startMs}-${idx}`}
                    type="button"
                    className={`fc-ribbon__seg fc-ribbon__seg--${seg.kind}`}
                    style={{ flex: `${weight} 1 0` }}
                    data-dim={dimmed || undefined}
                    data-selected={selectedSegIdx === idx || undefined}
                    data-actionable={actionable || undefined}
                    aria-label={`${segmentKindLabel(seg.kind)} ${formatClockHm(seg.startMs)}–${formatClockHm(seg.endMs)}`}
                    onMouseEnter={() => setHoveredSegIdx(idx)}
                    onMouseLeave={() => setHoveredSegIdx((cur) => (cur === idx ? null : cur))}
                    onFocus={() => setHoveredSegIdx(idx)}
                    onBlur={() => setHoveredSegIdx((cur) => (cur === idx ? null : cur))}
                    onClick={() => actionable && setSelectedSegIdx((cur) => (cur === idx ? null : idx))}
                  />
                );
              })
            )}
          </div>

          <div className="fc-ribbon__bounds cn-numeric">
            <span>{formatClockHm(report.startedAtMs)}</span>
            <div className="fc-ribbon__legend">
              <span><i className="fc-leg fc-leg--focus" />{t('focus.segFocus')}</span>
              <span><i className="fc-leg fc-leg--distract" />{t('focus.segDistract')}</span>
              <span><i className="fc-leg fc-leg--manual_pause" />{t('focus.segManualPause')}</span>
              <span><i className="fc-leg fc-leg--auto_pause" />{t('focus.segAutoPause')}</span>
            </div>
            <span>{report.endedAtMs ? formatClockHm(report.endedAtMs) : t('focus.liveNow')}</span>
          </div>

          {inspectedSeg && (
            <div className="fc-ribbon__detail">
              <span className={`fc-leg fc-leg--${inspectedSeg.kind}`} aria-hidden="true" />
              <span className="fc-ribbon__detail-time cn-numeric">
                {formatClockHm(inspectedSeg.startMs)}–{formatClockHm(inspectedSeg.endMs)}
              </span>
              <span className="fc-ribbon__detail-dur cn-numeric">
                {formatCompactDuration(Math.max(0, inspectedSeg.endMs - inspectedSeg.startMs))}
              </span>
              <span className="fc-ribbon__detail-kind">{segmentKindLabel(inspectedSeg.kind)}</span>
              {(inspectedSeg.appName || inspectedSeg.domain) && (
                <span className="fc-ribbon__detail-app">{inspectedSeg.domain || inspectedSeg.appName}</span>
              )}
              {inspectedSeg.title && <span className="fc-ribbon__detail-title">{inspectedSeg.title}</span>}
            </div>
          )}

          {selectedSeg && (
            <div className="fc-ribbon__action-bar">
              {selectedSeg.kind === 'auto_pause' && (selectedSeg.spanId != null || selectedSeg.undoToken != null) && (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={RotateCcw}
                  loading={busyKey === 'restore-span'}
                  onClick={() => void handleRestoreAutoPause(selectedSeg)}
                >
                  {t('focus.restoreAsFocus')}
                </Button>
              )}
              {selectedSeg.kind === 'distract' && (selectedSeg.domain || selectedSeg.exeKey) && (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={Check}
                  loading={busyKey === 'seg-align'}
                  onClick={() =>
                    void handleMarkAligned(
                      selectedSeg.domain ? 'domain' : 'app',
                      (selectedSeg.domain ?? selectedSeg.exeKey)!,
                      'seg-align',
                    )
                  }
                >
                  {report.subcategoryId || report.categoryId
                    ? t('focus.markAsAligned')
                    : t('focus.markSessionAligned')}
                </Button>
              )}
              <IconButton icon={X} size="sm" label={t('common.close')} onClick={() => setSelectedSegIdx(null)} />
            </div>
          )}
        </div>
      </div>

      <div className="fc-diag-grid">
        <section className="set-card fc-diag-card">
          <header className="fc-diag-card__head">
            <h3 className="fc-diag-card__title">{t('focus.awayAppsTitle')}</h3>
            <div className="fc-pill-group">
              <button
                type="button"
                className="fc-mini-pill"
                aria-pressed={awaySort === 'duration'}
                data-active={awaySort === 'duration' || undefined}
                onClick={() => setAwaySort('duration')}
              >
                {t('focus.sortByDuration')}
              </button>
              <button
                type="button"
                className="fc-mini-pill"
                aria-pressed={awaySort === 'count'}
                data-active={awaySort === 'count' || undefined}
                onClick={() => setAwaySort('count')}
              >
                {t('focus.sortByCount')}
              </button>
            </div>
          </header>

          {sortedAwayApps.length === 0 ? (
            <div className="fc-diag-empty">{t('focus.awayAppsEmpty')}</div>
          ) : (
            <div className="fc-away-list">
              {sortedAwayApps.map((item) => {
                const ratio = Math.max(4, Math.round((item.totalMs / maxAwayMs) * 100));
                return (
                  <div key={item.key} className="fc-away-row">
                    <div className="fc-away-row__top">
                      <span className="fc-away-row__name">{item.domain || item.displayName}</span>
                      <span className="fc-away-row__count cn-numeric">
                        {t('focus.visitCount', { count: item.visitCount })}
                      </span>
                      <span className="fc-away-row__dur cn-numeric">{formatCompactDuration(item.totalMs)}</span>
                      <button
                        type="button"
                        className="fc-away-row__allow"
                        disabled={busyKey !== null}
                        onClick={() => handleAwayNotDistracting(item)}
                      >
                        {t('focus.notDistraction')}
                      </button>
                    </div>
                    <div className="fc-away-row__track" aria-hidden="true">
                      <span className="fc-away-row__bar" style={{ width: `${ratio}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="set-card fc-diag-card">
          <header className="fc-diag-card__head">
            <h3 className="fc-diag-card__title">{t('focus.stayedScreensTitle')}</h3>
            {stayedScreens.length > 1 && (
              <div className="fc-pager cn-numeric">
                <IconButton
                  icon={ChevronLeft}
                  size="sm"
                  label={t('focus.prevScreen')}
                  disabled={clampedScreenIdx <= 0}
                  onClick={() => setScreenIdx((i) => Math.max(0, i - 1))}
                />
                <span>{clampedScreenIdx + 1} / {stayedScreens.length}</span>
                <IconButton
                  icon={ChevronRight}
                  size="sm"
                  label={t('focus.nextScreen')}
                  disabled={clampedScreenIdx >= stayedScreens.length - 1}
                  onClick={() => setScreenIdx((i) => Math.min(stayedScreens.length - 1, i + 1))}
                />
              </div>
            )}
          </header>

          {!activeScreen ? (
            <div className="fc-diag-empty">{t('focus.stayedScreensEmpty')}</div>
          ) : activeThumbUrl ? (
            <div className="fc-screen-thumb-wrap">
              <button
                type="button"
                className="fc-screen-thumb"
                onClick={(e) => {
                  zoomTriggerRef.current = e.currentTarget;
                  setZoomImgError(false);
                  setZoomScreen(activeScreen);
                }}
              >
                <img
                  src={activeThumbUrl}
                  alt={activeScreen.title || activeScreen.appName}
                  onError={() => {
                    if (activeScreen.frameId != null) {
                      setBrokenFrameIds((prev) => new Set(prev).add(activeScreen.frameId!));
                    }
                  }}
                />
                <span className="fc-screen-pill">
                  <span className="fc-screen-pill__app">{activeScreen.appName}</span>
                  <span aria-hidden="true">·</span>
                  <span className="cn-numeric">
                    {t('focus.contiguousStay', { dur: formatCompactDuration(activeScreen.contiguousMs) })}
                  </span>
                </span>
                <span className="fc-screen-zoom">
                  <Maximize2 size={12} strokeWidth={1.75} />
                  {t('focus.viewLargeImage')}
                </span>
              </button>
              {activeScreen.title && <div className="fc-screen-caption">{activeScreen.title}</div>}
            </div>
          ) : (
            <div className="fc-screen-fallback">
              <span className="fc-screen-fallback__icon" aria-hidden="true">
                {activeScreen.isPrivate ? <Lock size={16} strokeWidth={1.5} /> : <Monitor size={16} strokeWidth={1.5} />}
              </span>
              <div className="fc-screen-fallback__body">
                <div className="fc-screen-fallback__app">
                  {activeScreen.isPrivate ? t('focus.privateWindow') : activeScreen.appName}
                </div>
                {!activeScreen.isPrivate && (
                  <div className="fc-screen-fallback__title">
                    {activeScreen.domain || activeScreen.title || activeScreen.exeKey}
                  </div>
                )}
                <div className="fc-screen-fallback__meta cn-numeric">
                  <span>{t('focus.contiguousStay', { dur: formatCompactDuration(activeScreen.contiguousMs) })}</span>
                  <span aria-hidden="true">·</span>
                  <span>{t('focus.totalStay', { dur: formatCompactDuration(activeScreen.totalMs) })}</span>
                </div>
              </div>
            </div>
          )}
        </section>
      </div>

      {zoomScreen && zoomScreen.frameId != null &&
        createPortal(
          <div
            className="fc-zoom-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={`${zoomScreen.appName}${zoomScreen.title ? ` — ${zoomScreen.title}` : ''}`}
            onClick={() => setZoomScreen(null)}
          >
            <div className="fc-zoom-modal" onClick={(e) => e.stopPropagation()}>
              <div className="fc-zoom-modal__head">
                <span className="fc-zoom-modal__app">{zoomScreen.appName}</span>
                {zoomScreen.title && <span className="fc-zoom-modal__title">{zoomScreen.title}</span>}
                <span className="fc-zoom-modal__time cn-numeric">
                  {formatClockHm(zoomScreen.dwellStartMs)}–{formatClockHm(zoomScreen.dwellEndMs)}
                </span>
                <IconButton
                  ref={zoomCloseBtnRef}
                  icon={X}
                  size="sm"
                  label={t('common.close')}
                  onClick={() => setZoomScreen(null)}
                />
              </div>
              <div className="fc-zoom-modal__img">
                {zoomImgError ? (
                  <div className="fc-diag-empty">{t('focus.imageLoadFailed')}</div>
                ) : (
                  <img
                    src={srThumbUrl(zoomScreen.frameId, zoomScreen.fileRev, null, 760)}
                    alt={zoomScreen.title || zoomScreen.appName}
                    onError={() => setZoomImgError(true)}
                  />
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
