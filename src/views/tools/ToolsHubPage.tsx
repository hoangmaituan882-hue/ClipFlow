// 「小工具」聚合页（Apple HIG .content--grouped）：运行态置顶条 + 专注计时主卡 + 2 列快捷磁贴 + 伴侣扩展。

import './tools-hub.css';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronRight, MoreHorizontal, Pause, PictureInPicture2, Play, Puzzle, RotateCcw, Square, Timer } from 'lucide-react';
import { type CSSProperties, lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { focus } from '@/lib/ipc/focus';
import { plugins as pluginIpc } from '@/lib/ipc/system';
import { accelLabel, isMac } from '@/lib/platform';
import { useSettings } from '@/lib/settings';
import type { FocusCategory, FocusRecentPreset, FocusTimerSnapshot, ToolLaunchActionId } from '@/lib/types/focus';
import { Button, Icon, IconButton } from '@/ui/controls';
import { notify } from '@/ui/host';

import { formatSnapshotClock, resolveFocusLabel } from './focus/focusUtils';
import { parseToolsRoute, PLUGIN_ICONS, QUICK_TOOLS } from './toolsRegistry';

const loadFocusWorkspace = () =>
  import('./focus/FocusTimerWorkspace').then((m) => ({ default: m.FocusTimerWorkspace }));
const FocusTimerWorkspace = lazy(loadFocusWorkspace);

export function ToolsHubPage({
  section = null,
  sectionSeq = 0,
  onNavigate,
}: {
  section?: string | null;
  sectionSeq?: number;
  onNavigate: (page: 'settings', nextSection?: string | null) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const settings = useSettings();

  const [route, setRoute] = useState(() => parseToolsRoute(section));
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const menuWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setRoute(parseToolsRoute(section));
  }, [section, sectionSeq]);

  useEffect(() => {
    if (!openMenuId) return;
    const onDown = (e: PointerEvent) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(e.target as Node)) setOpenMenuId(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpenMenuId(null); };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('pointerdown', onDown); window.removeEventListener('keydown', onKey); };
  }, [openMenuId]);

  const snapQuery = useQuery<FocusTimerSnapshot>({ queryKey: ['focus-snapshot'], queryFn: focus.snapshot });
  const presetsQuery = useQuery<FocusRecentPreset[]>({ queryKey: ['focus-recent-presets'], queryFn: () => focus.recentPresets(6), enabled: route.view === 'hub' });
  const pluginsQuery = useQuery({ queryKey: ['plugins-list'], queryFn: pluginIpc.list, enabled: route.view === 'hub' });

  useEvent('focus-timer-state', (next) => { qc.setQueryData(['focus-snapshot'], next); setNowMs(Date.now()); });
  useEvent('focus-session-saved', () => {
    void qc.invalidateQueries({ queryKey: ['focus-recent-sessions'] });
    void qc.invalidateQueries({ queryKey: ['focus-recent-presets'] });
    void qc.invalidateQueries({ queryKey: ['focus-insights'] });
  });
  useEvent('focus-categories-changed', () => {
    void qc.invalidateQueries({ queryKey: ['focus-categories'] });
  });
  useEvent('plugins-changed', () => { void qc.invalidateQueries({ queryKey: ['plugins-list'] }); });

  const snap = snapQuery.data ?? null;
  const isRunning = Boolean(snap?.active && snap.status === 'running');

  useEffect(() => {
    if (!isRunning || route.view !== 'hub') return;
    setNowMs(Date.now());
    const id = window.setInterval(() => { if (!document.hidden) setNowMs(Date.now()); }, 1000);
    return () => window.clearInterval(id);
  }, [isRunning, route.view]);

  const hiddenPlugins = useMemo(
    () => (pluginsQuery.data ?? []).filter((p) => p.installed && !p.pref.showInSidebar),
    [pluginsQuery.data],
  );
  const lastPreset = presetsQuery.data?.[0] ?? null;

  const openFocus = (reviewSessionId: string | null = null) => setRoute({ view: 'focus', reviewSessionId });

  const handleQuickStart = async () => {
    if (busyKey) return;
    setBusyKey('quick-start');
    try {
      let next: FocusTimerSnapshot;
      if (lastPreset) {
        let categoryId = lastPreset.categoryId;
        let subcategoryId = lastPreset.subcategoryId;
        if (categoryId || subcategoryId) {
          const categories = await qc.fetchQuery<FocusCategory[]>({
            queryKey: ['focus-categories'],
            queryFn: focus.listCategories,
            staleTime: 30_000,
          });
          const active = categories.filter((c) => !c.archived);
          const major = categoryId
            ? active.find((c) => c.id === categoryId && c.parentId === null) ?? null
            : null;
          const sub =
            major && subcategoryId
              ? active.find((c) => c.id === subcategoryId && c.parentId === major.id) ?? null
              : null;
          categoryId = major?.id ?? null;
          subcategoryId = sub?.id ?? null;
        }
        next = await focus.start({
          mode: lastPreset.mode,
          targetMs: lastPreset.targetMs,
          categoryId,
          subcategoryId,
          taskTitle: lastPreset.taskTitle.trim() || null,
        });
      } else {
        next = await focus.start({ mode: 'countdown', targetMs: 25 * 60_000 });
      }
      qc.setQueryData(['focus-snapshot'], next);
      openFocus(null);
    } catch (err) {
      notify.error(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleLiveToggle = async () => {
    if (!snap || busyKey) return;
    setBusyKey('live-toggle');
    try {
      const next = snap.status === 'running' ? await focus.pause() : await focus.resume();
      qc.setQueryData(['focus-snapshot'], next);
    } catch (err) {
      notify.error(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleLiveWidgetToggle = async () => {
    if (!snap || busyKey) return;
    setBusyKey('live-widget');
    try {
      const nextSnap = await focus.toggleWidgetPopout();
      qc.setQueryData(['focus-snapshot'], nextSnap);
    } catch (err) {
      notify.error(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleLiveUndoAutoPause = async () => {
    const undo = snap?.autoPausePendingUndo;
    if (!snap?.sessionId || !undo || busyKey) return;
    setBusyKey('live-undo');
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
      setBusyKey(null);
    }
  };

  const handleLiveFinish = async () => {
    if (!snap || busyKey) return;
    setBusyKey('live-finish');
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
        openFocus(res.sessionId);
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setBusyKey(null);
    }
  };

  const runToolAction = (action: ToolLaunchActionId) => {
    setOpenMenuId(null);
    void focus.launchToolAction(action).catch(notify.error);
  };

  if (route.view === 'focus') {
    return (
      <Suspense fallback={null}>
        <FocusTimerWorkspace
          initialReviewSessionId={route.reviewSessionId}
          routeSeq={sectionSeq}
          onClearReview={() =>
            setRoute((cur) =>
              cur.view === 'focus' && cur.reviewSessionId !== null
                ? { view: 'focus', reviewSessionId: null }
                : cur,
            )
          }
          onBackToHub={() => setRoute({ view: 'hub', reviewSessionId: null })}
        />
      </Suspense>
    );
  }

  const liveClock = snap?.active ? formatSnapshotClock(snap, nowMs) : null;
  const liveDotColor = !snap
    ? 'var(--cn-green)'
    : snap.distracted || snap.status === 'auto_paused'
      ? 'var(--cn-orange)'
      : snap.status !== 'running'
        ? 'var(--cn-label-tertiary)'
        : snap.categoryColor || 'var(--cn-green)';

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
  const restoreMins = pendingUndo ? Math.round(pendingUndo.retroMs / 60_000) : 0;

  const lastSummary = lastPreset
    ? `${resolveFocusLabel(lastPreset, t('focus.quickFocus'))} · ${
        lastPreset.mode === 'stopwatch'
          ? '∞'
          : lastPreset.targetMs
            ? `${Math.max(1, Math.round(lastPreset.targetMs / 60_000))}m`
            : '25m'
      }`
    : null;

  return (
    <div className="page th-page">
      <div className="page__head">
        <h1 className="page__title">{t('tools.hub.title')}</h1>
      </div>

      <div className="page__body">
        <div className="th-stage">
          {snap?.active && liveClock && (
            <div className="set-card th-live-strip" onMouseEnter={() => void loadFocusWorkspace()}>
              <span className="th-live-strip__dot" style={{ background: liveDotColor }} aria-hidden="true" />
              <span className="th-live-strip__title">{resolveFocusLabel(snap, t('focus.quickFocus'))}</span>
              {snap.status === 'auto_paused' && (
                <span className="th-live-strip__badge">{t('focus.statusAutoPaused')}</span>
              )}
              <span className="th-live-strip__clock cn-numeric" data-overtime={liveClock.overtime || undefined}>
                {liveClock.text}
              </span>
              <div className="th-live-strip__actions">
                {showWidgetToggle && (
                  <IconButton
                    size="sm"
                    icon={PictureInPicture2}
                    active={snap.widgetVisible}
                    aria-pressed={snap.widgetVisible}
                    disabled={busyKey !== null}
                    label={widgetLabel}
                    data-tip={widgetLabel}
                    data-tip-side="top"
                    onClick={() => void handleLiveWidgetToggle()}
                  />
                )}
                {canRestoreAutoPause && (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={RotateCcw}
                    loading={busyKey === 'live-undo'}
                    disabled={busyKey !== null && busyKey !== 'live-undo'}
                    data-tip={t('focus.autoPauseRestore', { mins: restoreMins })}
                    data-tip-side="top"
                    onClick={() => void handleLiveUndoAutoPause()}
                  >
                    {t('focus.autoPauseRestoreShort')}
                  </Button>
                )}
                <Button size="sm" variant="secondary" icon={snap.status === 'running' ? Pause : Play} loading={busyKey === 'live-toggle'} onClick={() => void handleLiveToggle()}>
                  {snap.status === 'running' ? t('focus.pause') : t('focus.resume')}
                </Button>
                <Button size="sm" variant="secondary" icon={Check} loading={busyKey === 'live-finish'} onClick={() => void handleLiveFinish()}>
                  {t('focus.finishShort')}
                </Button>
                <button type="button" className="th-link-btn" onClick={() => openFocus(null)}>
                  <span>{t('tools.hub.viewReview')}</span>
                  <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </div>
            </div>
          )}

          <section className="set-group th-group--first">
            <h2 className="set-group__title">{t('tools.hub.sectionFocus')}</h2>
            <div
              className="set-card th-featured"
              onMouseEnter={() => void loadFocusWorkspace()}
              onFocus={() => void loadFocusWorkspace()}
            >
              <button type="button" className="th-featured__main" onClick={() => openFocus(null)}>
                <span className="th-badge" style={{ '--th-tint': 'var(--cn-orange)' } as CSSProperties}>
                  <Icon icon={Timer} size={16} />
                </span>
                <span className="th-featured__text">
                  <span className="th-featured__title">{t('tools.hub.focusTitle')}</span>
                  {snap?.active && liveClock ? (
                    <span className="th-featured__meta cn-numeric">
                      {resolveFocusLabel(snap, t('focus.quickFocus'))} · {liveClock.text}
                    </span>
                  ) : lastSummary ? (
                    <span className="th-featured__meta cn-numeric">
                      {t('tools.hub.lastTask', { task: lastSummary })}
                    </span>
                  ) : null}
                </span>
              </button>
              <div className="th-featured__actions">
                {!snap?.active && (
                  <Button size="sm" variant="primary" icon={Play} loading={busyKey === 'quick-start'} onClick={() => void handleQuickStart()}>
                    {t('tools.hub.startFocus')}
                  </Button>
                )}
                <button type="button" className="th-open-chev" aria-label={t('tools.hub.openWorkspace')} onClick={() => openFocus(null)}>
                  <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </div>
            </div>
          </section>

          <section className="set-group">
            <h2 className="set-group__title">{t('tools.hub.sectionQuick')}</h2>
            <div className="th-grid">
              {QUICK_TOOLS.map((item) => {
                const rawHotkey = item.hotkeyField ? settings?.hotkeys?.[item.hotkeyField] : '';
                const hotkeyText = rawHotkey ? accelLabel(rawHotkey) : '';
                const hasOverflow = Boolean(item.overflowActions?.length);
                const menuOpen = openMenuId === item.id;
                return (
                  <div
                    key={item.id}
                    ref={menuOpen ? menuWrapRef : undefined}
                    className="set-card th-tile-wrap"
                    onContextMenu={
                      hasOverflow
                        ? (e) => {
                            e.preventDefault();
                            setOpenMenuId((cur) => (cur === item.id ? null : item.id));
                          }
                        : undefined
                    }
                  >
                    <button type="button" className="th-tile" onClick={() => runToolAction(item.action)}>
                      <span className="th-badge th-badge--sm" style={{ '--th-tint': item.tint } as CSSProperties}>
                        <Icon icon={item.icon} size={15} />
                      </span>
                      <span className="th-tile__label">{t(item.labelKey)}</span>
                      {hotkeyText && <span className="th-tile__kbd cn-numeric">{hotkeyText}</span>}
                    </button>
                    {hasOverflow && (
                      <button
                        type="button"
                        className="th-tile__more"
                        aria-label={t('tools.hub.moreActions')}
                        aria-expanded={menuOpen}
                        onClick={() => setOpenMenuId((cur) => (cur === item.id ? null : item.id))}
                      >
                        <MoreHorizontal size={14} strokeWidth={1.75} />
                      </button>
                    )}
                    {menuOpen && item.overflowActions && (
                      <div className="th-popover" role="menu">
                        {item.overflowActions.map((sub) => (
                          <button key={sub.action} type="button" role="menuitem" className="th-popover__item" onClick={() => runToolAction(sub.action)}>
                            {t(sub.labelKey)}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          <section className="set-group">
            <h2 className="set-group__title">{t('tools.hub.sectionExtensions')}</h2>
            <div className="set-card">
              {hiddenPlugins.map((item) => {
                const PIcon = PLUGIN_ICONS[item.icon] ?? Puzzle;
                const label = t(`settings.plugins.items.${item.id}.name`, { defaultValue: item.name });
                return (
                  <div key={item.id} className="th-ext-row">
                    <button
                      type="button"
                      className="th-ext-row__main"
                      onClick={() => {
                        void pluginIpc
                          .launch(item.id)
                          .then(() => qc.invalidateQueries({ queryKey: ['plugins-list'] }))
                          .catch(notify.error);
                      }}
                    >
                      <span className="th-badge th-badge--sm" style={{ '--th-tint': 'var(--cn-teal)' } as CSSProperties}>
                        <Icon icon={PIcon} size={14} />
                      </span>
                      <span className="th-ext-row__title">{label}</span>
                      {item.running && <span className="th-ext-row__dot" aria-hidden="true" />}
                    </button>
                    {item.running && (
                      <button
                        type="button"
                        className="th-ext-row__stop"
                        aria-label={t('settings.plugins.stop')}
                        onClick={() => {
                          void pluginIpc
                            .stop(item.id)
                            .then(() => qc.invalidateQueries({ queryKey: ['plugins-list'] }))
                            .catch(notify.error);
                        }}
                      >
                        <Square size={10} fill="currentColor" strokeWidth={1.8} />
                      </button>
                    )}
                  </div>
                );
              })}
              <button
                type="button"
                className="th-ext-row th-ext-row--link"
                onClick={() => onNavigate('settings', 'plugins')}
              >
                <span className="th-badge th-badge--sm" style={{ '--th-tint': 'var(--cn-label-secondary)' } as CSSProperties}>
                  <Icon icon={Puzzle} size={14} />
                </span>
                <span className="th-ext-row__title">{t('tools.hub.extensionStore')}</span>
                <ChevronRight size={14} strokeWidth={1.75} className="th-ext-row__chev" aria-hidden="true" />
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
