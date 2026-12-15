// 设置页「内存与性能」面板（只读诊断视图，按唯一 PID 去重汇总内存并拆解模块与窗口）

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatBytes } from '@/lib/format';
import { system } from '@/lib/ipc';
import type { MemorySnapshot, OcrEngineBreakdown, WebviewSharedBreakdown, WindowMemoryBreakdown } from '@/lib/types';
import { Button, Switch } from '@/ui/controls';
import { notify } from '@/ui/overlays';

import { Group, Row } from './settingsParts';

function fmtBytesOrUnknown(bytes: number | null | undefined, unknown: string): string {
  return bytes == null ? unknown : formatBytes(bytes);
}

function sharedKindLabel(kind: string, t: (key: string, opts?: Record<string, unknown>) => string): string {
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
  const known = new Set(['main', 'clipboardPanel', 'captureOverlay', 'island', 'notes', 'screenTime', 'toast', 'toolWindow', 'other']);
  return t(`settings.performance.role.${known.has(role) ? role : 'other'}`);
}

function windowReasonLabel(w: WindowMemoryBreakdown, t: (key: string, opts?: Record<string, unknown>) => string): string {
  if (w.reason === 'idleCountdown' && w.releaseLeftSecs != null) {
    return t('settings.performance.reason.idleCountdown', { secs: w.releaseLeftSecs });
  }
  const known = new Set(['visible', 'suspended', 'capturePrewarm', 'clipboardPrewarm', 'toastResident', 'mainHidden', 'hiddenResident']);
  return t(`settings.performance.reason.${known.has(w.reason) ? w.reason : 'hiddenResident'}`);
}

function ocrEngineDesc(e: OcrEngineBreakdown, t: (key: string, opts?: Record<string, unknown>) => string): string {
  if (!e.running) return t('settings.performance.ocrStopped');
  const pidPart = e.pid != null ? `${t('settings.performance.pid', { pid: e.pid })} · ` : '';
  if (e.idleSecs == null) return `${pidPart}${t('settings.performance.running')}`;
  if (e.autoReleaseSecs > 0) {
    return `${pidPart}${t('settings.performance.ocrIdle', { idle: e.idleSecs, limit: e.autoReleaseSecs })}`;
  }
  return `${pidPart}${t('settings.performance.ocrIdleNoLimit', { idle: e.idleSecs })}`;
}

export function MemoryPerformancePanel({ active }: { active: boolean }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [reclaiming, setReclaiming] = useState<'ocr' | 'windows' | null>(null);

  const query = useQuery<MemorySnapshot>({
    queryKey: ['system-memory-snapshot'],
    queryFn: system.memorySnapshot,
    enabled: active,
    refetchInterval: active && autoRefresh ? 3000 : false,
    refetchOnWindowFocus: active,
  });

  const snap = query.data;
  const unknown = t('settings.performance.unknown');
  const anyOcrRunning = Boolean(snap?.ocrEngines.some((e) => e.running));

  const runReclaim = async (target: 'ocr' | 'windows') => {
    setReclaiming(target);
    try {
      const res = await system.reclaimMemory(target);
      qc.setQueryData(['system-memory-snapshot'], res.snapshot);
      if (target === 'ocr') {
        notify.success(
          res.ocrReleased
            ? t('settings.performance.reclaimOcrDone')
            : t('settings.performance.reclaimOcrBusy'),
        );
      } else {
        notify.success(
          res.windowsDestroyed > 0
            ? t('settings.performance.reclaimWinDone', { count: res.windowsDestroyed })
            : t('settings.performance.reclaimWinNone'),
        );
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setReclaiming(null);
    }
  };

  return (
    <>
      <Group id="performance" title={t('settings.performance.overviewTitle')} note={t('settings.performance.overviewNote')}>
        <Row
          title={t('settings.performance.totalRam')}
          desc={
            snap
              ? t('settings.performance.totalDesc', {
                  count: snap.processCount,
                  private: fmtBytesOrUnknown(snap.totalPrivateBytes, unknown),
                })
              : '…'
          }
        >
          <span className="set-row__value cn-numeric" style={{ fontWeight: 600 }}>
            {snap ? fmtBytesOrUnknown(snap.totalWorkingSetBytes, unknown) : '…'}
          </span>
          <Button
            size="sm"
            icon={RefreshCw}
            loading={query.isFetching}
            onClick={() => void query.refetch()}
          >
            {t('settings.performance.refresh')}
          </Button>
        </Row>
        <Row title={t('settings.performance.autoRefresh')} desc={t('settings.performance.autoRefreshDesc')}>
          <Switch checked={autoRefresh} onChange={setAutoRefresh} />
        </Row>
        <Row title={t('settings.performance.reclaimTitle')} desc={t('settings.performance.reclaimDesc')}>
          <Button
            size="sm"
            variant="secondary"
            icon={Sparkles}
            loading={reclaiming === 'ocr'}
            disabled={!anyOcrRunning || reclaiming !== null}
            onClick={() => void runReclaim('ocr')}
          >
            {t('settings.performance.reclaimOcr')}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon={Trash2}
            loading={reclaiming === 'windows'}
            disabled={reclaiming !== null}
            onClick={() => void runReclaim('windows')}
          >
            {t('settings.performance.reclaimWindows')}
          </Button>
        </Row>
      </Group>

      <Group id="performance" title={t('settings.performance.coreGroup')}>
        <Row
          title={t('settings.performance.mainProcess')}
          desc={
            snap
              ? `${t('settings.performance.pid', { pid: snap.mainProcess.pid })} · ${t('settings.performance.privateLabel', {
                  size: fmtBytesOrUnknown(snap.mainProcess.privateBytes, unknown),
                })} · ${t('settings.performance.mainProcessDesc')}`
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
            title={engine.kind === 'paddle' ? t('settings.performance.ocrPaddle') : t('settings.performance.ocrRapid')}
            desc={ocrEngineDesc(engine, t)}
          >
            <span className="set-row__value cn-numeric">
              {engine.running ? fmtBytesOrUnknown(engine.workingSetBytes, unknown) : t('settings.performance.notRunning')}
            </span>
          </Row>
        ))}
      </Group>

      <Group
        id="performance"
        title={t('settings.performance.webviewSharedGroup')}
        note={snap && !snap.webviewAttributionSupported ? t('settings.performance.webviewUnsupportedNote') : undefined}
      >
        {snap && snap.webviewShared.length === 0 ? (
          <Row title={t('settings.performance.webviewSharedEmpty')} />
        ) : (
          (snap?.webviewShared ?? []).map((proc: WebviewSharedBreakdown) => (
            <Row
              key={`${proc.kind}-${proc.pid}`}
              title={sharedKindLabel(proc.kind, t)}
              desc={`${t('settings.performance.pid', { pid: proc.pid })} · ${t('settings.performance.privateLabel', {
                size: fmtBytesOrUnknown(proc.privateBytes, unknown),
              })}`}
            >
              <span className="set-row__value cn-numeric">
                {fmtBytesOrUnknown(proc.workingSetBytes, unknown)}
              </span>
            </Row>
          ))
        )}
      </Group>

      <Group id="performance" title={t('settings.performance.windowsGroup')}>
        {snap && snap.windows.length === 0 ? (
          <Row title={t('settings.performance.windowsEmpty')} />
        ) : (
          (snap?.windows ?? []).map((win) => {
            const parts: string[] = [windowReasonLabel(win, t)];
            if (win.rendererPid != null) {
              parts.push(t('settings.performance.pid', { pid: win.rendererPid }));
            }
            if (win.privateBytes != null) {
              parts.push(t('settings.performance.privateLabel', { size: formatBytes(win.privateBytes) }));
            }
            if (win.sharedRenderer && win.sharedWith.length > 0) {
              parts.push(t('settings.performance.sharedBadge', { others: win.sharedWith.join(', ') }));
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
      </Group>
    </>
  );
}
