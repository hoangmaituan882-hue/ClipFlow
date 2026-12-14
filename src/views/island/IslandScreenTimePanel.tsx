// 灵动岛「屏幕时间」8 场景实时面板：
// flow / create / browse / distract (Drifty 三态纠偏) / video_learn / call / privacy / rest (含归来补录)。

import type { TFunction } from 'i18next';
import {
  BookOpen,
  Coffee,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  GraduationCap,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Shield,
  Sparkles,
} from 'lucide-react';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import type { IslandScreenTimePayload } from '@/lib/types';

import { ISLAND_COLORS } from './islandData';

function fmtSpan(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem > 0 ? `${h}h ${rem}m` : `${h}h`;
}

function sceneMeta(scene: string, isZh: boolean, t: TFunction): { label: string; color: string; bg: string } {
  switch (scene) {
    case 'paused':
      return { label: t('island.paused'), color: '#a1a1aa', bg: 'rgba(142, 142, 147, 0.22)' };
    case 'create':
      return { label: isZh ? '创作推进' : 'Creating', color: '#38bdf8', bg: 'rgba(10, 132, 255, 0.22)' };
    case 'browse':
      return { label: t('island.screenBrowsing'), color: '#5ac8fa', bg: 'rgba(50, 173, 230, 0.20)' };
    case 'distract':
      return { label: t('island.screenBrowsing'), color: '#ff7a61', bg: 'rgba(255, 107, 74, 0.22)' };
    case 'video_learn':
      return { label: t('island.screenLearning'), color: '#30d158', bg: 'rgba(48, 209, 88, 0.20)' };
    case 'call':
      return { label: t('island.screenCall'), color: '#30d158', bg: 'rgba(48, 209, 88, 0.22)' };
    case 'privacy':
      return { label: t('island.screenPrivacy'), color: '#a1a1aa', bg: 'rgba(142, 142, 147, 0.22)' };
    case 'rest':
      return { label: t('island.screenRest'), color: ISLAND_COLORS.mint, bg: `${ISLAND_COLORS.mint}2e` };
    case 'flow':
    default:
      return { label: isZh ? '专注中' : 'Focusing', color: ISLAND_COLORS.orange, bg: `${ISLAND_COLORS.orange}2e` };
  }
}

export const IslandScreenTimePanel = memo(function IslandScreenTimePanel({
  data,
  now,
  onActionDone,
}: {
  data: IslandScreenTimePayload | null;
  now: number;
  onActionDone?: () => void;
}) {
  const { i18n, t } = useTranslation();
  const isZh = i18n.language.startsWith('zh');

  const scene = data?.capturePaused ? 'paused' : data?.privacyShield ? 'privacy' : data?.scene ?? 'flow';
  const meta = sceneMeta(scene, isZh, t);
  const hidden = scene === 'privacy' || scene === 'paused' || data?.privacyBlur;
  const focusPct = Math.max(0, Math.min(100, Math.round(data?.todayFocusPct ?? 0)));
  const activeMs = data?.todayActiveMs ?? 0;
  const contMs = data?.continuousMs ?? 0;
  const budgetLeftPct = Math.max(0, Math.min(100, Math.round((data?.distractBudgetLeft ?? 1) * 100)));

  const ruleKind = data?.domain ? 'domain' : 'title';
  const rulePattern = (data?.domain || data?.subwindowName || data?.exeKey || '').slice(0, 64);

  const handleQuickRule = (targetStage: 'create' | 'distract') => {
    if (!rulePattern) return;
    void screenRecord
      .createRule({
        matchKind: ruleKind,
        pattern: rulePattern,
        targetStage,
        priority: 25,
        origin: 'island',
      })
      .then(() => onActionDone?.())
      .catch(() => undefined);
  };

  const handleQuickOfflineLog = (label: string) => {
    const endMs = Date.now();
    const startMs = endMs - 20 * 60_000;
    void screenRecord
      .addManualSession({
        startMs,
        endMs,
        stage: 'create',
        note: label,
      })
      .then(() => onActionDone?.())
      .catch(() => undefined);
  };

  const restRemainMs =
    data?.restUntilMs && data.restUntilMs > now ? data.restUntilMs - now : 0;

  return (
    <div
      style={{
        height: '100%',
        padding: '10px 14px 12px',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        gap: 8,
        color: '#f5f5f7',
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {/* 顶行：场景徽章 + 当前窗口/域名 + 持续时长 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
        {/* Mini 专注环 */}
        <svg width="34" height="34" viewBox="0 0 36 36" style={{ flex: 'none' }} aria-hidden="true">
          <circle cx="18" cy="18" r="14" fill="none" stroke="rgba(255,255,255,0.12)" strokeWidth="3.2" />
          <circle
            cx="18"
            cy="18"
            r="14"
            fill="none"
            stroke={meta.color}
            strokeWidth="3.2"
            strokeLinecap="round"
            strokeDasharray={2 * Math.PI * 14}
            strokeDashoffset={2 * Math.PI * 14 * (1 - focusPct / 100)}
            transform="rotate(-90 18 18)"
          />
          <text
            x="18"
            y="21"
            textAnchor="middle"
            fontSize="9.5"
            fontWeight="700"
            fill="#fff"
            className="cn-numeric"
          >
            {focusPct}
          </text>
        </svg>

        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '2px 7px',
                borderRadius: 999,
                fontSize: 10.5,
                fontWeight: 600,
                background: meta.bg,
                color: meta.color,
                whiteSpace: 'nowrap',
              }}
            >
              {scene === 'video_learn' && <GraduationCap size={11} />}
              {scene === 'call' && <Mic size={11} />}
              {scene === 'privacy' && <Shield size={11} />}
              {scene === 'rest' && <Coffee size={11} />}
              {scene === 'browse' && <Globe size={11} />}
              <span>{meta.label}</span>
            </span>
            <strong
              className="cn-truncate"
              style={{ fontSize: 13, fontWeight: 600, color: '#fff' }}
            >
              {hidden ? t('island.screentime') : data?.appName || t('island.screentime')}
            </strong>
          </div>
          {!hidden && (data?.domain || data?.subwindowName) && (
            <div className="cn-truncate" style={{ fontSize: 11, color: 'rgba(255,255,255,0.58)' }}>
              {data.domain || data.subwindowName}
            </div>
          )}
        </div>

        <div style={{ textAlign: 'right', flex: 'none' }}>
          <div className="cn-numeric" style={{ fontSize: 14, fontWeight: 700, color: meta.color }}>
            {scene === 'rest' && restRemainMs > 0 ? fmtSpan(restRemainMs) : fmtSpan(contMs)}
          </div>
          <div className="cn-numeric" style={{ fontSize: 10, color: 'rgba(255,255,255,0.48)' }}>
            {isZh ? `今日 ${fmtSpan(activeMs)}` : `Today ${fmtSpan(activeMs)}`}
          </div>
        </div>
      </div>

      {/* 中间场景态详情区 */}
      {scene === 'distract' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: 'rgba(255,255,255,0.62)' }}>
            <span>{isZh ? '今日娱乐配额剩余' : 'Distraction budget left'}</span>
            <span className="cn-numeric">{budgetLeftPct}%</span>
          </div>
          <div style={{ height: 5, borderRadius: 999, background: 'rgba(255,255,255,0.12)', overflow: 'hidden' }}>
            <div
              style={{
                width: `${budgetLeftPct}%`,
                height: '100%',
                borderRadius: 999,
                background: meta.color,
              }}
            />
          </div>
        </div>
      )}

      {scene === 'rest' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 10.5, color: 'rgba(255,255,255,0.55)' }}>
            {isZh ? '补录离线时段:' : 'Log offline:'}
          </span>
          {(isZh ? ['线下会议', '白板讨论', '阅读充电'] : ['Meeting', 'Whiteboard', 'Reading']).map((lbl) => (
            <button
              key={lbl}
              type="button"
              style={pillStyle('rgba(255,255,255,0.1)', '#fff')}
              onClick={() => handleQuickOfflineLog(lbl)}
            >
              <BookOpen size={10} />
              <span>{lbl}</span>
            </button>
          ))}
        </div>
      )}

      {/* 底部场景专属动作条 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        {scene === 'distract' ? (
          <>
            <button
              type="button"
              style={{ ...pillStyle(meta.bg, meta.color), flex: 1.2, justifyContent: 'center' }}
              onClick={() => {
                void screenRecord.focusLastFlow().then(() => onActionDone?.()).catch(() => undefined);
              }}
            >
              <RotateCcw size={11} />
              <span className="cn-truncate">
                {!data?.privacyBlur && data?.returnAppName
                  ? isZh
                    ? `切回 ${data.returnAppName}`
                    : `Back to ${data.returnAppName}`
                  : isZh
                    ? '切回专注'
                    : 'Return'}
              </span>
            </button>
            <button
              type="button"
              style={{ ...pillStyle('rgba(255,255,255,0.12)', '#fff'), flex: 0.9, justifyContent: 'center' }}
              onClick={() => {
                void screenRecord.islandRest(15).then(() => onActionDone?.()).catch(() => undefined);
              }}
            >
              <Coffee size={11} />
              <span>{isZh ? '休息 15m' : 'Rest 15m'}</span>
            </button>
            <button
              type="button"
              style={{ ...pillStyle('rgba(255,255,255,0.12)', '#fff'), flex: 0.9, justifyContent: 'center' }}
              onClick={() => {
                if (!rulePattern) return;
                void screenRecord
                  .islandNotDrift(ruleKind, rulePattern, data?.subwindowName || data?.appName || rulePattern)
                  .then(() => onActionDone?.())
                  .catch(() => undefined);
              }}
            >
              <Sparkles size={11} />
              <span>{isZh ? '不算分心' : 'Not drift'}</span>
            </button>
          </>
        ) : scene === 'browse' ? (
          <>
            <button
              type="button"
              style={{ ...pillStyle(meta.bg, meta.color), flex: 1, justifyContent: 'center' }}
              onClick={() => handleQuickRule('create')}
            >
              <span>{isZh ? '归为创作' : 'Mark Creative'}</span>
            </button>
            <button
              type="button"
              style={{ ...pillStyle('rgba(255,255,255,0.12)', '#fff'), flex: 1, justifyContent: 'center' }}
              onClick={() => handleQuickRule('distract')}
            >
              <span>{isZh ? '设为分心' : 'Mark Drift'}</span>
            </button>
            <button
              type="button"
              style={pillStyle('rgba(255,255,255,0.1)', '#fff')}
              onClick={() => void screenRecord.openWindow('overview').catch(() => undefined)}
            >
              <ExternalLink size={11} />
            </button>
          </>
        ) : scene === 'video_learn' ? (
          <>
            <button
              type="button"
              style={{ ...pillStyle('rgba(255,255,255,0.12)', '#fff'), flex: 1, justifyContent: 'center' }}
              onClick={() => handleQuickRule('distract')}
            >
              <span>{isZh ? '改标分心' : 'Mark as Drift'}</span>
            </button>
            <button
              type="button"
              style={{ ...pillStyle('rgba(255,255,255,0.12)', '#fff'), flex: 1, justifyContent: 'center' }}
              onClick={() => void screenRecord.openWindow('overview').catch(() => undefined)}
            >
              <ExternalLink size={11} />
              <span>{isZh ? '打开工作台' : 'Workbench'}</span>
            </button>
          </>
        ) : scene === 'rest' ? (
          <>
            <button
              type="button"
              style={{ ...pillStyle(meta.color, '#111'), flex: 1, justifyContent: 'center' }}
              onClick={() => void screenRecord.islandEndRest().then(() => onActionDone?.()).catch(() => undefined)}
            >
              <Play size={11} />
              <span>{isZh ? '提前结束休息' : 'End Break'}</span>
            </button>
            <button
              type="button"
              style={pillStyle('rgba(255,255,255,0.12)', '#fff')}
              onClick={() => void screenRecord.openWindow('overview').catch(() => undefined)}
            >
              <ExternalLink size={11} />
              <span>{isZh ? '工作台' : 'Open'}</span>
            </button>
          </>
        ) : (
          /* flow / create / call / privacy */
          <>
            <button
              type="button"
              style={{ ...pillStyle('rgba(255,255,255,0.12)', '#fff'), flex: 1, justifyContent: 'center' }}
              onClick={() => void screenRecord.openWindow('overview').catch(() => undefined)}
            >
              <ExternalLink size={11} />
              <span>{isZh ? '打开屏幕时间工作台' : 'Open Screen Time'}</span>
            </button>
            <button
              type="button"
              style={pillStyle(
                data?.privacyBlur ? meta.bg : 'rgba(255,255,255,0.1)',
                '#fff',
              )}
              title={isZh ? '防窥模糊' : 'Privacy blur'}
              onClick={() => void screenRecord.setPrivacyBlur(!(data?.privacyBlur ?? false)).catch(() => undefined)}
            >
              {data?.privacyBlur ? <EyeOff size={12} /> : <Eye size={12} />}
            </button>
            <button
              type="button"
              style={pillStyle('rgba(255,255,255,0.1)', '#fff')}
              title={data?.capturePaused ? (isZh ? '恢复记录' : 'Resume') : (isZh ? '暂停记录' : 'Pause')}
              onClick={() => void screenRecord.setPaused(!(data?.capturePaused ?? false)).catch(() => undefined)}
            >
              {data?.capturePaused ? <Play size={12} /> : <Pause size={12} />}
            </button>
          </>
        )}
      </div>
    </div>
  );
});

function pillStyle(bg: string, color: string): React.CSSProperties {
  return {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    height: 28,
    padding: '0 10px',
    borderRadius: 999,
    border: 'none',
    background: bg,
    color,
    fontSize: 11.5,
    fontWeight: 600,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  };
}
