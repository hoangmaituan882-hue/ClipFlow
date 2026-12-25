// 设置页「内存与性能」面板（严格对齐 macOS 系统设置 · 通用 · 储存空间 HIG 规范）

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  ChevronRight,
  ClipboardList,
  Cpu,
  Crop,
  Hourglass,
  Languages,
  type LucideIcon,
  PanelTop,
  RefreshCw,
  Sparkles,
  StickyNote,
} from 'lucide-react';
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatBytes } from '@/lib/format';
import { system } from '@/lib/ipc/system';
import type {
  MemoryModuleId,
  MemorySnapshot,
  ModuleMemoryBreakdown,
  ModuleToolItem,
  ModuleWindowItem,
  OcrEngineBreakdown,
  WebviewSharedBreakdown,
  WindowMemoryBreakdown,
} from '@/lib/types';
import { Button, Collapsible, Icon, IconButton } from '@/ui/controls';
import { notify } from '@/ui/host';

import { MemoryModuleDrawer } from './MemoryModuleDrawer';
import { formatCalmMemory, MemorySegmentBar } from './MemorySegmentBar';
import { Group, Row } from './settingsParts';

const ONE_MB = 1024 * 1024;
const DELTA_SHOW_MS = 2200;

const MODULE_ORDER: readonly MemoryModuleId[] = [
  'screen_time',
  'capture_ocr',
  'notes',
  'island',
  'clipboard',
  'translate',
  'tools',
  'telemetry_sync',
  'core',
];

const MODULE_META: Record<MemoryModuleId, { icon: LucideIcon; color: string }> = {
  screen_time: { icon: Hourglass, color: 'var(--cn-indigo)' },
  capture_ocr: { icon: Crop, color: 'var(--cn-blue, var(--cn-accent))' },
  notes: { icon: StickyNote, color: 'var(--cn-orange)' },
  island: { icon: PanelTop, color: 'var(--cn-teal)' },
  clipboard: { icon: ClipboardList, color: 'var(--cn-green)' },
  translate: { icon: Languages, color: 'var(--cn-mint)' },
  tools: { icon: Sparkles, color: 'var(--cn-purple)' },
  telemetry_sync: { icon: Activity, color: 'var(--cn-pink)' },
  core: { icon: Cpu, color: 'var(--cn-label-secondary)' },
};

type TranslateFn = (key: string, opts?: Record<string, unknown>) => string;

function fmtBytesOrUnknown(bytes: number | null | undefined, unknown: string): string {
  return bytes == null ? unknown : formatBytes(bytes);
}

function sharedKindLabel(kind: string, t: TranslateFn): string {
  switch (kind) {
    case 'browser':
      return t('settings.performance.kindBrowser');
    case 'gpu':
      return t('settings.performance.kindGpu');
    case 'utility':
      return t('settings.performance.kindUtility');
    case 'renderer':
      return t('settings.performance.kindRenderer');
    default:
      return t('settings.performance.kindOther', { kind });
  }
}

function windowRoleLabel(role: string, t: (key: string) => string): string {
  const known = new Set([
    'main',
    'clipboardPanel',
    'captureOverlay',
    'island',
    'notes',
    'screenTime',
    'toast',
    'toolWindow',
    'other',
  ]);
  return t(`settings.performance.role.${known.has(role) ? role : 'other'}`);
}

function windowReasonLabel(w: WindowMemoryBreakdown, t: TranslateFn): string {
  if (w.reason === 'idleCountdown' && w.releaseLeftSecs != null) {
    return t('settings.performance.reason.idleCountdown', { secs: w.releaseLeftSecs });
  }
  const known = new Set([
    'visible',
    'suspended',
    'capturePrewarm',
    'clipboardPrewarm',
    'toastResident',
    'mainHidden',
    'hiddenResident',
  ]);
  return t(`settings.performance.reason.${known.has(w.reason) ? w.reason : 'hiddenResident'}`);
}

function ocrEngineDesc(e: OcrEngineBreakdown, t: TranslateFn): string {
  if (!e.running) return t('settings.performance.ocrStopped');
  const pidPart = e.pid != null ? `${t('settings.performance.pid', { pid: e.pid })} · ` : '';
  if (e.idleSecs == null) return `${pidPart}${t('settings.performance.running')}`;
  if (e.autoReleaseSecs > 0) {
    return `${pidPart}${t('settings.performance.ocrIdle', { idle: e.idleSecs, limit: e.autoReleaseSecs })}`;
  }
  return `${pidPart}${t('settings.performance.ocrIdleNoLimit', { idle: e.idleSecs })}`;
}

function moduleCollapsedHint(mod: ModuleMemoryBreakdown, t: TranslateFn): string | null {
  if (!mod.enabled && mod.id !== 'core') return null;
  if (mod.state === 'native_light') {
    if (mod.id === 'island') return t('settings.performance.hintPillOnly');
    if (mod.id === 'notes') return t('settings.performance.hintEdgeBarOnly');
  }
  const visibleCount = mod.windows.filter((w) => w.visible && w.kind === 'webview').length;
  if (visibleCount >= 2) {
    return t('settings.performance.hintWindowCount', { count: visibleCount });
  }
  return null;
}

export function MemoryPerformancePanel({ active }: { active: boolean }) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const [expandedIds, setExpandedIds] = useState<Set<MemoryModuleId>>(() => new Set());
  const [hoveredModuleId, setHoveredModuleId] = useState<MemoryModuleId | null>(null);
  const [listPaused, setListPaused] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [techOpen, setTechOpen] = useState(false);
  const [deltaBanner, setDeltaBanner] = useState<{ freedBytes: number; seq: number } | null>(null);
  const deltaTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (deltaTimerRef.current !== null) {
        window.clearTimeout(deltaTimerRef.current);
      }
    };
  }, []);

  const showFreedDelta = useCallback((freedBytes: number) => {
    if (freedBytes < ONE_MB) return;
    if (deltaTimerRef.current !== null) {
      window.clearTimeout(deltaTimerRef.current);
    }
    setDeltaBanner((prev) => ({ freedBytes, seq: (prev?.seq ?? 0) + 1 }));
    deltaTimerRef.current = window.setTimeout(() => {
      setDeltaBanner(null);
      deltaTimerRef.current = null;
    }, DELTA_SHOW_MS);
  }, []);

  const query = useQuery<MemorySnapshot>({
    queryKey: ['system-memory-snapshot'],
    queryFn: system.memorySnapshot,
    enabled: active,
    refetchInterval: active && !listPaused && busyKey === null ? 3000 : false,
    refetchOnWindowFocus: active,
    placeholderData: (prev) => prev,
  });

  const snap = query.data;
  const modules = useMemo(() => snap?.modules ?? [], [snap]);

  const orderedModules = useMemo(() => {
    const orderIdx = (id: MemoryModuleId) => {
      const idx = MODULE_ORDER.indexOf(id);
      return idx >= 0 ? idx : MODULE_ORDER.length;
    };
    const isEnabledGroup = (m: ModuleMemoryBreakdown) => m.enabled || m.id === 'core';
    return [...modules].sort((a, b) => {
      const ga = isEnabledGroup(a) ? 0 : 1;
      const gb = isEnabledGroup(b) ? 0 : 1;
      if (ga !== gb) return ga - gb;
      return orderIdx(a.id) - orderIdx(b.id);
    });
  }, [modules]);

  const hasReclaimable = useMemo(() => {
    if (!snap) return false;
    return modules.some(
      (m) =>
        m.windows.some((w) => w.canRelease) ||
        m.tools.some((tool) => tool.action === 'unload' || tool.action === 'clear_cache'),
    );
  }, [snap, modules]);

  const moduleName = useCallback(
    (id: MemoryModuleId) => t(`settings.performance.module.${id}`),
    [t],
  );

  const toggleExpand = useCallback((id: MemoryModuleId) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const selectFromBar = useCallback((id: MemoryModuleId) => {
    setExpandedIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const handleManualRefresh = async () => {
    setBusyKey('refresh');
    try {
      const res = await query.refetch();
      if (res.error) {
        notify.error(res.error);
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleReclaimIdle = async () => {
    setBusyKey('reclaim-idle');
    try {
      await qc.cancelQueries({ queryKey: ['system-memory-snapshot'] });
      const prevTotal =
        qc.getQueryData<MemorySnapshot>(['system-memory-snapshot'])?.totalWorkingSetBytes ?? null;
      const res = await system.reclaimMemory('all');
      qc.setQueryData(['system-memory-snapshot'], res.snapshot);
      const nextTotal = res.snapshot.totalWorkingSetBytes;
      const freedDelta =
        prevTotal != null && nextTotal != null ? Math.max(0, prevTotal - nextTotal) : 0;
      const somethingReleased =
        res.ocrReleased || res.windowsDestroyed > 0 || Boolean(res.cachesCleared) || freedDelta >= ONE_MB;
      if (freedDelta >= ONE_MB) {
        showFreedDelta(freedDelta);
      } else if (!somethingReleased) {
        notify.info(t('settings.performance.reclaimIdleNone'));
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleModule = async (moduleId: MemoryModuleId, enabled: boolean) => {
    setBusyKey(`toggle:${moduleId}`);
    try {
      await qc.cancelQueries({ queryKey: ['system-memory-snapshot'] });
      const res = await system.toggleModule(moduleId, enabled);
      qc.setQueryData(['system-memory-snapshot'], res.snapshot);
      showFreedDelta(res.freedBytes);
    } catch (err) {
      notify.error(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleToolAction = async (
    moduleId: MemoryModuleId,
    tool: ModuleToolItem,
    nextEnabled?: boolean,
  ) => {
    setBusyKey(`tool:${moduleId}:${tool.id}`);
    try {
      await qc.cancelQueries({ queryKey: ['system-memory-snapshot'] });
      const isToggleAction =
        tool.action === 'toggle_input_stats' ||
        tool.action === 'toggle_sync' ||
        tool.action === 'toggle_webdav_sync';
      const res =
        isToggleAction && nextEnabled !== undefined
          ? await system.toggleModule(tool.id, nextEnabled)
          : await system.reclaimModule(moduleId, tool.id);
      qc.setQueryData(['system-memory-snapshot'], res.snapshot);
      showFreedDelta(res.freedBytes);
    } catch (err) {
      notify.error(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleLocateWindow = async (win: ModuleWindowItem) => {
    setBusyKey(`locate:${win.id}`);
    try {
      const res = await system.locateWindow(win.id);
      if (res.action === 'opened') {
        void query.refetch();
      }
      if (res.located && res.monitorIndex != null) {
        notify.info(t('settings.performance.locatedMonitor', { n: res.monitorIndex }));
      } else if (!res.located) {
        notify.info(t('settings.performance.locateUnavailable'));
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleCloseWindow = async (win: ModuleWindowItem) => {
    setBusyKey(`close:${win.id}`);
    try {
      await qc.cancelQueries({ queryKey: ['system-memory-snapshot'] });
      const res = await system.closeWindow(win.id);
      qc.setQueryData(['system-memory-snapshot'], res.snapshot);
      showFreedDelta(res.freedBytes);
    } catch (err) {
      notify.error(err);
    } finally {
      setBusyKey(null);
    }
  };

  const standbyNote =
    snap?.standbyEstimateBytes != null
      ? t('settings.performance.standbyNote', { standby: formatCalmMemory(snap.standbyEstimateBytes) })
      : undefined;

  const unknown = t('settings.performance.unknown');
  const sectionLabel = t('settings.section.performance');

  return (
    <>
      <div
        onMouseEnter={() => setListPaused(true)}
        onMouseLeave={() => {
          setListPaused(false);
          setHoveredModuleId(null);
        }}
      >
        <Group id="performance" title={t('settings.performance.overviewTitle')} note={standbyNote}>
          <div className="mem-overview">
            <div className="mem-hero">
              <div className="mem-hero__total">
                <span className="mem-hero__value cn-numeric">
                  {snap ? formatCalmMemory(snap.totalWorkingSetBytes, '—') : '—'}
                </span>
                {deltaBanner && (
                  <span key={deltaBanner.seq} className="mem-hero__delta cn-numeric" aria-live="polite">
                    −{formatCalmMemory(deltaBanner.freedBytes)}
                  </span>
                )}
              </div>
              <div className="mem-hero__actions">
                <Button
                  size="sm"
                  variant="secondary"
                  loading={busyKey === 'reclaim-idle'}
                  disabled={!hasReclaimable || busyKey !== null}
                  onClick={() => void handleReclaimIdle()}
                >
                  {t('settings.performance.releaseIdle')}
                </Button>
                <IconButton
                  icon={RefreshCw}
                  size="sm"
                  label={t('settings.performance.refresh')}
                  className={busyKey === 'refresh' ? 'mem-refresh-btn is-spinning' : 'mem-refresh-btn'}
                  disabled={busyKey !== null}
                  onClick={() => void handleManualRefresh()}
                />
              </div>
            </div>

            {query.isError && !snap ? (
              <div className="mem-overview__error" role="status">
                {t('settings.performance.loadError')}
              </div>
            ) : (
              <MemorySegmentBar
                modules={orderedModules}
                totalBytes={snap?.totalWorkingSetBytes ?? null}
                hoveredModuleId={hoveredModuleId}
                onHoverModule={setHoveredModuleId}
                onSelectModule={selectFromBar}
                moduleName={moduleName}
                otherLabel={t('settings.performance.otherSegment')}
              />
            )}
          </div>
        </Group>

        <section
          className="set-group"
          data-section="performance"
          data-search={`${sectionLabel} ${t('settings.performance.modulesTitle')}`}
        >
          <h2 className="set-group__title">{t('settings.performance.modulesTitle')}</h2>
          <div className="set-card mem-mod-list" onMouseLeave={() => setHoveredModuleId(null)}>
            {orderedModules.map((mod) => {
              const isOpen = expandedIds.has(mod.id);
              const meta = MODULE_META[mod.id] ?? MODULE_META.core;
              const name = moduleName(mod.id);
              const hint = moduleCollapsedHint(mod, t);
              const disabledModule = !mod.enabled && mod.id !== 'core';
              const isSharedOnly =
                !disabledModule && mod.memoryBytes == null && mod.sharedWithModules.length > 0;
              const rightValue = disabledModule
                ? t('settings.performance.stateDisabled')
                : isSharedOnly
                  ? t('settings.performance.sharedShort')
                  : formatCalmMemory(mod.memoryBytes, '—');

            return (
              <div key={mod.id} className="mem-mod-item" data-open={isOpen || undefined}>
                <button
                  type="button"
                  className="mem-mod-row"
                  aria-expanded={isOpen}
                  data-highlight={hoveredModuleId === mod.id || undefined}
                  onMouseEnter={() => setHoveredModuleId(mod.id)}
                  onMouseLeave={() => setHoveredModuleId((cur) => (cur === mod.id ? null : cur))}
                  onClick={() => toggleExpand(mod.id)}
                >
                  <span
                    className="mem-mod-row__badge"
                    style={{ '--mem-tint': meta.color } as CSSProperties}
                    data-muted={disabledModule || undefined}
                  >
                    <Icon icon={meta.icon} size={15} />
                  </span>
                  <span className="mem-mod-row__label">
                    <span className="mem-mod-row__title">{name}</span>
                    {hint && <span className="mem-mod-row__hint">{hint}</span>}
                  </span>
                  <span className="mem-mod-row__mem cn-numeric" data-muted={disabledModule || undefined}>
                    {rightValue}
                  </span>
                  <ChevronRight
                    size={14}
                    strokeWidth={1.75}
                    className="mem-mod-row__chev"
                    data-open={isOpen || undefined}
                    aria-hidden
                  />
                </button>

                <Collapsible open={isOpen}>
                  <MemoryModuleDrawer
                    module={mod}
                    moduleName={name}
                    busyKey={busyKey}
                    onToggleModule={(id, en) => void handleToggleModule(id, en)}
                    onToolAction={(id, tool, next) => void handleToolAction(id, tool, next)}
                    onLocateWindow={(w) => void handleLocateWindow(w)}
                    onCloseWindow={(w) => void handleCloseWindow(w)}
                  />
                </Collapsible>
              </div>
            );
          })}
          </div>
        </section>
      </div>

      <div className="mem-tech">
        <button
          type="button"
          className="mem-tech__trigger"
          aria-expanded={techOpen}
          onClick={() => setTechOpen((v) => !v)}
        >
          <ChevronRight
            size={13}
            strokeWidth={1.75}
            className="mem-tech__chev"
            data-open={techOpen || undefined}
            aria-hidden
          />
          <span>{t('settings.performance.techDetails')}</span>
        </button>

        <Collapsible open={techOpen}>
          <div className="mem-tech__body">
            {snap && (
              <div className="mem-tech__summary cn-numeric">
                <span>
                  {t('settings.performance.totalDesc', {
                    count: snap.processCount,
                    private: fmtBytesOrUnknown(snap.totalPrivateBytes, unknown),
                  })}
                </span>
                <span>{fmtBytesOrUnknown(snap.totalWorkingSetBytes, unknown)}</span>
              </div>
            )}

            <section className="mem-tech__group">
              <h2 className="mem-tech__title">{t('settings.performance.coreGroup')}</h2>
              <div className="set-card">
                <Row
                  title={t('settings.performance.mainProcess')}
                  desc={
                    snap
                      ? `${t('settings.performance.pid', { pid: snap.mainProcess.pid })} · ${t(
                          'settings.performance.privateLabel',
                          { size: fmtBytesOrUnknown(snap.mainProcess.privateBytes, unknown) },
                        )} · ${t('settings.performance.mainProcessDesc')}`
                      : t('settings.performance.mainProcessDesc')
                  }
                >
                  <span className="set-row__value cn-numeric">
                    {snap ? fmtBytesOrUnknown(snap.mainProcess.workingSetBytes, unknown) : '…'}
                  </span>
                </Row>
                {(snap?.ocrEngines ?? []).map((engine) => (
                  <Row
                    key={engine.kind}
                    title={
                      engine.kind === 'paddle'
                        ? t('settings.performance.ocrPaddle')
                        : t('settings.performance.ocrRapid')
                    }
                    desc={ocrEngineDesc(engine, t)}
                  >
                    <span className="set-row__value cn-numeric">
                      {engine.running
                        ? fmtBytesOrUnknown(engine.workingSetBytes, unknown)
                        : t('settings.performance.notRunning')}
                    </span>
                  </Row>
                ))}
              </div>
            </section>

            <section className="mem-tech__group">
              <h2 className="mem-tech__title">{t('settings.performance.webviewSharedGroup')}</h2>
              <div className="set-card">
                {snap && snap.webviewShared.length === 0 ? (
                  <Row title={t('settings.performance.webviewSharedEmpty')} />
                ) : (
                  (snap?.webviewShared ?? []).map((proc: WebviewSharedBreakdown) => (
                    <Row
                      key={`${proc.kind}-${proc.pid}`}
                      title={sharedKindLabel(proc.kind, t)}
                      desc={`${t('settings.performance.pid', { pid: proc.pid })} · ${t(
                        'settings.performance.privateLabel',
                        { size: fmtBytesOrUnknown(proc.privateBytes, unknown) },
                      )}`}
                    >
                      <span className="set-row__value cn-numeric">
                        {fmtBytesOrUnknown(proc.workingSetBytes, unknown)}
                      </span>
                    </Row>
                  ))
                )}
              </div>
              {snap && !snap.webviewAttributionSupported && (
                <p className="set-note">{t('settings.performance.webviewUnsupportedNote')}</p>
              )}
            </section>

            <section className="mem-tech__group">
              <h2 className="mem-tech__title">{t('settings.performance.windowsGroup')}</h2>
              <div className="set-card">
                {snap && snap.windows.length === 0 ? (
                  <Row title={t('settings.performance.windowsEmpty')} />
                ) : (
                  (snap?.windows ?? []).map((win) => {
                    const parts: string[] = [windowReasonLabel(win, t)];
                    if (win.rendererPid != null) {
                      parts.push(t('settings.performance.pid', { pid: win.rendererPid }));
                    }
                    if (win.privateBytes != null) {
                      parts.push(
                        t('settings.performance.privateLabel', { size: formatBytes(win.privateBytes) }),
                      );
                    }
                    if (win.sharedRenderer && win.sharedWith.length > 0) {
                      parts.push(
                        t('settings.performance.sharedBadge', { others: win.sharedWith.join(', ') }),
                      );
                    }
                    return (
                      <Row
                        key={win.label}
                        title={`${windowRoleLabel(win.role, t)} (${win.label})`}
                        desc={parts.join(' · ')}
                      >
                        <span className="set-row__value cn-numeric">
                          {win.rendererPid != null
                            ? fmtBytesOrUnknown(win.workingSetBytes, unknown)
                            : unknown}
                        </span>
                      </Row>
                    );
                  })
                )}
              </div>
            </section>
          </div>
        </Collapsible>
      </div>
    </>
  );
}
