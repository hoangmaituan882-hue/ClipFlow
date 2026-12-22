// 每周一打开屏幕时间（完整模式 / 简洁模式）自动弹窗提示查看上周周报。

import './report.css';

import { Sparkles } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import type { WeeklyPromptStatus } from '@/lib/types';

import { formatReportDuration } from './reportFormat';

export function MondayWeeklyReportDialog({
  onOpenReport,
}: {
  onOpenReport: (weekMondayKey: string) => void;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const [prompt, setPrompt] = useState<WeeklyPromptStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    void screenRecord
      .weeklyPromptStatus()
      .then((res) => {
        if (!cancelled && res.shouldShow) {
          setPrompt(res);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!prompt) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const key = prompt.weekMondayKey;
        setPrompt(null);
        void screenRecord.weeklyPromptDismiss(key).catch(() => undefined);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [prompt]);

  if (!prompt) return null;

  const dismiss = () => {
    const key = prompt.weekMondayKey;
    setPrompt(null);
    void screenRecord.weeklyPromptDismiss(key).catch(() => undefined);
  };

  const openNow = () => {
    const key = prompt.weekMondayKey;
    setPrompt(null);
    void screenRecord.weeklyPromptDismiss(key).catch(() => undefined);
    onOpenReport(key);
  };

  return (
    <div
      className="sr-monday-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={isZh ? '上周周报已准备好' : 'Last Week Report Ready'}
      onClick={dismiss}
    >
      <div className="sr-monday-card" onClick={(e) => e.stopPropagation()}>
        <div className="sr-monday-card__top">
          <span className="sr-monday-card__eyebrow">
            <Sparkles size={13} />
            <span>{isZh ? '周一好 · 周一回响' : 'Happy Monday · Weekly Echo'}</span>
          </span>
          <h3>{isZh ? '上周的屏幕周报已准备好' : 'Last week’s report is ready'}</h3>
          <p>{prompt.weekTitle}</p>
        </div>
        <div className="sr-monday-card__body">
          <div className="sr-monday-card__metric">
            <strong>{formatReportDuration(prompt.totalSecs, isZh)}</strong>
            <span>
              {isZh ? `共活跃 ${prompt.activeDays} 天` : `${prompt.activeDays} active days`}
              {prompt.topAppName
                ? isZh
                  ? ` · 最常用 ${prompt.topAppName}`
                  : ` · Top: ${prompt.topAppName}`
                : ''}
            </span>
          </div>
          {prompt.funLine && <p className="sr-monday-card__quote">{prompt.funLine}</p>}
          <div className="sr-monday-card__acts">
            <button type="button" className="sr-rep-btn" onClick={dismiss}>
              {isZh ? '稍后再看' : 'Later'}
            </button>
            <button type="button" className="sr-rep-btn is-primary" onClick={openNow}>
              <Sparkles size={13} />
              <span>{isZh ? '查看上周周报' : 'View Last Week'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
