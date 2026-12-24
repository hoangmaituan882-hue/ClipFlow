// 灵动岛录屏与内部长耗时任务（模型下载 / 长截图 / 更新）实时进度订阅。

import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';

import type { RecordingState } from '../islandData';

function normalizePct(v: number | null | undefined): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0;
  return v <= 1 ? Math.round(v * 100) : Math.round(Math.min(100, Math.max(0, v)));
}

export function useIslandTasksAndRecording() {
  const { t } = useTranslation();
  const [recording, setRecording] = useState<RecordingState | null>(null);
  const [taskInfo, setTaskInfo] = useState<{ label: string; pct: number } | null>(null);

  // 录屏实时活动
  useEvent('gif-state', (ev) => {
    if (ev.active) {
      setRecording({ active: true, elapsedMs: 0, frames: 0 });
    } else {
      setRecording(null);
    }
  });
  useEvent('gif-progress', (p) => {
    setRecording((prev) => (prev ? { active: true, elapsedMs: p.elapsedMs, frames: p.frames } : null));
  });

  // ClipFlow 内部长耗时任务实时进度环（模型下载、长截图拼接、应用更新）
  useEvent('ocr-engine-download', (d) => {
    if (!d.stage || d.error) {
      setTaskInfo(null);
    } else {
      setTaskInfo({
        label: d.stage === 'extracting' ? t('island.taskExtracting') : t('island.taskOcrDownload'),
        pct: normalizePct(d.progress),
      });
    }
  });
  useEvent('ocr-latex-download', (d) => {
    if (!d.stage || d.error) {
      setTaskInfo(null);
    } else {
      setTaskInfo({
        label: d.stage === 'extracting' ? t('island.taskExtracting') : t('island.taskLatexDownload'),
        pct: normalizePct(d.progress),
      });
    }
  });
  useEvent('longshot-state', (s) => {
    if (s.active) {
      setTaskInfo({ label: t('island.taskLongshot'), pct: 12 });
    } else {
      setTaskInfo(null);
    }
  });
  useEvent('longshot-progress', (p) => {
    setTaskInfo({
      label: `${t('island.taskLongshot')} · ${p.frames}f`,
      pct: Math.min(96, Math.max(15, p.frames * 12)),
    });
  });
  useEvent('update-status', (u) => {
    if (u.stage === 'downloading' || u.stage === 'verifying' || u.stage === 'installing') {
      setTaskInfo({
        label: t('island.taskUpdating'),
        pct: normalizePct(u.progress),
      });
    } else {
      setTaskInfo((prev) => (prev?.label === t('island.taskUpdating') ? null : prev));
    }
  });

  return { recording, taskInfo };
}
