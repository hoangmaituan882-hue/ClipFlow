// 数据目录迁移 / 使用已有数据模态框（macOS HIG 风格；迁移期间禁止 Esc 与遮罩关闭）。

import * as RadixDialog from '@radix-ui/react-dialog';
import { AlertTriangle, FolderInput, HardDrive } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { on } from '@/lib/events';
import { formatBytes } from '@/lib/format';
import { system } from '@/lib/ipc/system';
import { useRecedeBackdrop } from '@/lib/motion';
import { renderChineseBreaks, zhHeadingProps } from '@/lib/typography';
import type { DataDirInspect, DataMigrationProgress } from '@/lib/types';
import { Button, Spinner } from '@/ui/controls';

export interface DataMoveDialogProps {
  open: boolean;
  inspect: DataDirInspect | null;
  pickedDir: string | null;
  onClose: () => void;
}

export function DataMoveDialog({ open, inspect, pickedDir, onClose }: DataMoveDialogProps) {
  const { t } = useTranslation();
  const unlistenRef = useRef<(() => void) | null>(null);
  const sessionSeqRef = useRef(0);

  const [migrating, setMigrating] = useState(false);
  const [progress, setProgress] = useState<DataMigrationProgress | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const active = open && inspect !== null;
  const activeRef = useRef(active);
  activeRef.current = active;
  useRecedeBackdrop(active);

  // 打开、关闭或更换目标时重置内部状态并作废未完成的异步会话
  useEffect(() => {
    sessionSeqRef.current += 1;
    unlistenRef.current?.();
    unlistenRef.current = null;
    setMigrating(false);
    setProgress(null);
    setErrorMsg(null);
  }, [active, inspect?.targetDir]);

  // 组件卸载时确保退订进度事件并拦截残留回调
  useEffect(() => {
    return () => {
      activeRef.current = false;
      sessionSeqRef.current += 1;
      unlistenRef.current?.();
      unlistenRef.current = null;
    };
  }, []);

  if (!active || !inspect) return null;

  const isExisting = inspect.existingClipflowData;
  const title = isExisting
    ? t('settings.storage.moveDlg.titleExisting')
    : pickedDir === null
      ? t('settings.storage.moveDlg.titleDefault')
      : t('settings.storage.moveDlg.titleMove');

  const handleUseExisting = async () => {
    if (migrating) return;
    const seq = ++sessionSeqRef.current;
    setErrorMsg(null);
    setMigrating(true);
    try {
      await system.changeDataDir(pickedDir, 'use_existing');
      // 成功时应用即将重启，保持锁定状态避免误操作
    } catch (err) {
      if (!activeRef.current || sessionSeqRef.current !== seq) return;
      setMigrating(false);
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleMigrate = async () => {
    if (migrating || !inspect.hasEnoughSpace) return;
    const seq = ++sessionSeqRef.current;
    setErrorMsg(null);
    setMigrating(true);
    setProgress({
      stage: 'preparing',
      copiedBytes: 0,
      totalBytes: inspect.transferBytes,
      copiedFiles: 0,
      totalFiles: 0,
      currentItem: null,
      message: null,
    });

    try {
      unlistenRef.current?.();
      unlistenRef.current = null;
      const unlisten = await on('data-migration-progress', (payload) => {
        if (!activeRef.current || sessionSeqRef.current !== seq) return;
        setProgress(payload);
        if (payload.stage === 'error' && payload.message) {
          setErrorMsg(payload.message);
        }
      });
      if (!activeRef.current || sessionSeqRef.current !== seq) {
        unlisten();
        return;
      }
      unlistenRef.current = unlisten;
      await system.changeDataDir(pickedDir, 'migrate');
      // 迁移完成后后端会触发重启，保持重启状态显示
    } catch (err) {
      unlistenRef.current?.();
      unlistenRef.current = null;
      if (!activeRef.current || sessionSeqRef.current !== seq) return;
      setMigrating(false);
      setProgress(null);
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const stage = progress?.stage ?? 'preparing';
  const totalBytes = progress?.totalBytes ?? 0;
  const copiedBytes = progress?.copiedBytes ?? 0;
  const isDeterminate = stage === 'files' && totalBytes > 0;
  const pct = isDeterminate ? Math.min(100, Math.max(0, Math.round((copiedBytes / totalBytes) * 100))) : 0;

  return (
    <RadixDialog.Root
      open={active}
      onOpenChange={(next) => {
        if (!next && !migrating) onClose();
      }}
    >
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="cn-dialog-overlay" />
        <RadixDialog.Content
          className="cn-dialog move-dlg"
          aria-describedby={undefined}
          onEscapeKeyDown={(e) => {
            if (migrating) e.preventDefault();
          }}
          onPointerDownOutside={(e) => {
            if (migrating) e.preventDefault();
          }}
          onInteractOutside={(e) => {
            if (migrating) e.preventDefault();
          }}
        >
          <div className="cn-dialog__inner">
            <div className="move-dlg__head">
              <span className="move-dlg__icon" aria-hidden>
                {isExisting ? <HardDrive size={18} strokeWidth={1.75} /> : <FolderInput size={18} strokeWidth={1.75} />}
              </span>
              <RadixDialog.Title className="cn-dialog__title move-dlg__title" {...zhHeadingProps(title)}>
                {renderChineseBreaks(title)}
              </RadixDialog.Title>
            </div>

            <div className="move-dlg__path-block">
              <div className="move-dlg__label">{t('settings.storage.moveDlg.targetLabel')}</div>
              <div className="move-dlg__path cn-selectable">{inspect.targetDir}</div>
            </div>

            {isExisting ? (
              <>
                {inspect.existingSummary && (
                  <div className="move-dlg__summary">
                    <div className="move-dlg__stat">
                      <span className="move-dlg__stat-label">{t('settings.storage.moveDlg.existingTotal')}</span>
                      <span className="move-dlg__stat-val cn-numeric">{formatBytes(inspect.existingSummary.bytes)}</span>
                    </div>
                    <div className="move-dlg__stat">
                      <span className="move-dlg__stat-label">{t('settings.storage.moveDlg.existingScreenshots')}</span>
                      <span className="move-dlg__stat-val cn-numeric">
                        {inspect.existingSummary.screenshotsCount.toLocaleString()}
                      </span>
                    </div>
                    <div className="move-dlg__stat">
                      <span className="move-dlg__stat-label">{t('settings.storage.moveDlg.existingNotes')}</span>
                      <span className="move-dlg__stat-val cn-numeric">
                        {inspect.existingSummary.notesCount.toLocaleString()}
                      </span>
                    </div>
                    <div className="move-dlg__stat">
                      <span className="move-dlg__stat-label">{t('settings.storage.moveDlg.existingClipboard')}</span>
                      <span className="move-dlg__stat-val cn-numeric">
                        {inspect.existingSummary.clipboardCount.toLocaleString()}
                      </span>
                    </div>
                  </div>
                )}
                <p className="move-dlg__note">{t('settings.storage.moveDlg.existingDesc')}</p>
                {migrating && (
                  <div className="move-dlg__restarting" role="status" aria-live="polite">
                    <Spinner size={14} />
                    <span>{t('settings.storage.moveDlg.switching')}</span>
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="move-dlg__stats">
                  <div className="move-dlg__stat">
                    <span className="move-dlg__stat-label">{t('settings.storage.moveDlg.transferSize')}</span>
                    <span className="move-dlg__stat-val cn-numeric">{formatBytes(inspect.transferBytes)}</span>
                  </div>
                  <div className="move-dlg__stat">
                    <span className="move-dlg__stat-label">{t('settings.storage.moveDlg.volumeFree')}</span>
                    <span
                      className="move-dlg__stat-val cn-numeric"
                      data-danger={!inspect.hasEnoughSpace || undefined}
                    >
                      {inspect.availableBytes != null ? formatBytes(inspect.availableBytes) : '—'}
                    </span>
                  </div>
                </div>

                {!inspect.hasEnoughSpace ? (
                  <div className="move-dlg__warn" role="alert">
                    <AlertTriangle size={14} strokeWidth={1.75} aria-hidden />
                    <span>{t('settings.storage.moveDlg.insufficientSpace')}</span>
                  </div>
                ) : (
                  !migrating && (
                    <p className="move-dlg__note">
                      {inspect.sameVolume
                        ? t('settings.storage.moveDlg.sameVolumeNote')
                        : t('settings.storage.moveDlg.crossVolumeNote')}
                    </p>
                  )
                )}

                {migrating && progress && (
                  <div className="move-dlg__progress" role="status" aria-live="polite">
                    <div className="move-dlg__progress-head">
                      <span className="move-dlg__stage">
                        {t(`settings.storage.moveDlg.stage.${stage}`)}
                      </span>
                      {isDeterminate && <span className="move-dlg__pct cn-numeric">{pct}%</span>}
                    </div>
                    <div className="move-dlg__bar" aria-hidden>
                      <div
                        className={isDeterminate ? 'move-dlg__bar-fill' : 'move-dlg__bar-fill is-indeterminate'}
                        style={isDeterminate ? { width: `${pct}%` } : undefined}
                      />
                    </div>
                    <div className="move-dlg__progress-meta cn-numeric">
                      <span>
                        {totalBytes > 0 ? `${formatBytes(copiedBytes)} / ${formatBytes(totalBytes)}` : ''}
                      </span>
                      <span>
                        {progress.totalFiles > 0
                          ? t('settings.storage.moveDlg.filesProgress', {
                              done: progress.copiedFiles.toLocaleString(),
                              total: progress.totalFiles.toLocaleString(),
                            })
                          : ''}
                      </span>
                    </div>
                    {progress.currentItem && stage === 'files' && (
                      <div className="move-dlg__current">{progress.currentItem}</div>
                    )}
                  </div>
                )}
              </>
            )}

            {errorMsg && (
              <div className="move-dlg__error" role="alert">
                {errorMsg}
              </div>
            )}

            <div className="cn-dialog__actions move-dlg__actions">
              <Button variant="secondary" disabled={migrating} onClick={onClose}>
                {t('common.cancel')}
              </Button>
              {isExisting ? (
                <Button variant="primary" loading={migrating} disabled={migrating} onClick={() => void handleUseExisting()}>
                  {t('settings.storage.moveDlg.confirmExisting')}
                </Button>
              ) : (
                <Button
                  variant="primary"
                  loading={migrating}
                  disabled={migrating || !inspect.hasEnoughSpace}
                  onClick={() => void handleMigrate()}
                >
                  {t('settings.storage.moveDlg.confirmMigrate')}
                </Button>
              )}
            </div>
          </div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
