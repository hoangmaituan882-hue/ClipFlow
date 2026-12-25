// 截图库日期分组胶囊右侧的轻量 OCR 触发 / 进度胶囊。
// 无待识字截图且非当前活跃任务时自动隐藏；左键识字/暂停，右键打开待机自动识字设置。

import { Loader2, ScanText } from 'lucide-react';
import { memo, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';

import type { LibraryOcrStatus } from '@/lib/types/core';

export interface LibraryGroupOcrPillProps {
  groupKey: string;
  groupTitle: string;
  pendingIds: number[];
  isGlobalProgressTarget?: boolean;
  status: LibraryOcrStatus | null;
  busy?: boolean;
  onStartGroup: (groupKey: string, shotIds: number[]) => void;
  onCancel: () => void;
  onContextMenu: (e: MouseEvent<HTMLButtonElement>, groupKey: string) => void;
}

export const LibraryGroupOcrPill = memo(function LibraryGroupOcrPill({
  groupKey,
  groupTitle,
  pendingIds,
  isGlobalProgressTarget = false,
  status,
  busy = false,
  onStartGroup,
  onCancel,
  onContextMenu,
}: LibraryGroupOcrPillProps) {
  const { t } = useTranslation();

  const isThisGroupActive = Boolean(status?.running && status.activeGroup === groupKey);
  const isGlobalRunning = Boolean(status?.running && status.activeGroup === null);
  const isThisGroupRunning =
    isThisGroupActive || (isGlobalRunning && isGlobalProgressTarget && pendingIds.length > 0);

  if (pendingIds.length === 0 && !isThisGroupActive) {
    return null;
  }

  const isOtherGroupRunning = Boolean(status?.running && !isThisGroupRunning);
  const isUnavailable = busy || isOtherGroupRunning;

  const label = isThisGroupRunning
    ? status && status.total > 0
      ? t('library.ocrPill.progress', { done: status.processed, total: status.total })
      : t('library.ocrPill.run')
    : pendingIds.length > 1
      ? t('library.ocrPill.runCount', { count: pendingIds.length })
      : t('library.ocrPill.run');

  const ariaLabel =
    isThisGroupRunning && status && status.total > 0
      ? `${groupTitle} ${t('library.ocrPill.run')} ${label}`
      : `${groupTitle} ${label}`;

  const tip = isThisGroupRunning
    ? t('library.ocrPill.tipRunning')
    : isOtherGroupRunning
      ? t('library.ocrPill.tipBusy')
      : t('library.ocrPill.tip');

  return (
    <button
      type="button"
      className="lib-ocr-pill"
      data-running={isThisGroupRunning ? 'true' : undefined}
      data-busy={isUnavailable ? 'true' : undefined}
      aria-label={ariaLabel}
      aria-busy={isThisGroupRunning || undefined}
      aria-disabled={isUnavailable || undefined}
      data-tip={tip}
      data-tip-allow-disabled={isOtherGroupRunning ? 'true' : undefined}
      data-tip-side="bottom"
      onClick={(e) => {
        e.stopPropagation();
        if (isUnavailable) return;
        if (isThisGroupRunning) {
          onCancel();
        } else if (pendingIds.length > 0) {
          onStartGroup(groupKey, pendingIds);
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e, groupKey);
      }}
    >
      {isThisGroupRunning ? (
        <Loader2 size={12} strokeWidth={2} className="lib-ocr-pill__spin" aria-hidden="true" />
      ) : (
        <ScanText size={12} strokeWidth={1.8} aria-hidden="true" />
      )}
      <span>{label}</span>
    </button>
  );
});
