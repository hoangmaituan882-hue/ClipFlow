// 灵动岛「按应用分轨混音」二级子视图（参考 Volum + Apple Control Center）：
// - 顶部保留返回 / 活跃计数徽标 / 一键复位 100% / 刷新 / 系统音量合成器直达；
// - 紧贴顶部固定「主音量 + 麦克风闭麦」紧凑条，单屏即可平衡全局与应用分轨；
// - 每个发声/已开音频会话的应用展示原生高清图标（点击静音 + 珊瑚红微弹徽标）、
//   零 React 重渲染的 3 柱实时电平声波（直连 mixerPeakStore）、等宽百分比与原生 range 滑块。

import { motion, useReducedMotion } from 'framer-motion';
import {
  ChevronLeft,
  ExternalLink,
  Mic,
  MicOff,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { island } from '@/lib/ipc/workspace';
import { assetUrl } from '@/lib/platform';
import type { AudioAppSession } from '@/lib/types';

import {
  getLatestMixerPeak,
  subscribeMixerPeak,
  subscribeMixerSessionChange,
} from './mixerPeakStore';

/** 单应用 3 柱实时电平声波：通过 DOM ref 直接写入 scaleY，0Hz React 重渲染。 */
const AppLevelWave = memo(function AppLevelWave({
  appId,
  muted,
  initialActive,
  initialPeak,
  reduce,
}: {
  appId: string;
  muted: boolean;
  initialActive: boolean;
  initialPeak: number;
  reduce: boolean;
}) {
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const b0Ref = useRef<HTMLSpanElement | null>(null);
  const b1Ref = useRef<HTMLSpanElement | null>(null);
  const b2Ref = useRef<HTMLSpanElement | null>(null);
  const mutedRef = useRef(muted);
  mutedRef.current = muted;

  const paint = useCallback(
    (peak: number, active: boolean, phase: number) => {
      const effectivePeak = mutedRef.current ? 0 : peak;
      const sounding = !mutedRef.current && effectivePeak > 0.015;
      const wrap = wrapRef.current;
      if (wrap) {
        wrap.dataset.sounding = sounding ? '1' : '0';
        wrap.dataset.active = !mutedRef.current && active ? '1' : '0';
      }
      if (reduce) return;
      const bars = [b0Ref.current, b1Ref.current, b2Ref.current];
      const base = sounding ? Math.min(1, Math.pow(effectivePeak, 0.72) * 1.18) : 0;
      for (let i = 0; i < 3; i++) {
        const el = bars[i];
        if (!el) continue;
        if (!sounding) {
          el.style.transform = 'scaleY(0.2)';
          continue;
        }
        const wave = 0.62 + 0.38 * Math.sin(phase * 0.45 + i * 1.35);
        const h = Math.max(0.22, Math.min(1, base * wave));
        el.style.transform = `scaleY(${h.toFixed(3)})`;
      }
    },
    [reduce],
  );

  useEffect(() => {
    const latest = getLatestMixerPeak(appId);
    paint(Math.max(initialPeak, latest.peak), initialActive || latest.active, latest.phase);
    return subscribeMixerPeak(appId, (frame) => {
      paint(frame.peak, frame.active, frame.phase);
    });
  }, [appId, initialActive, initialPeak, muted, paint]);

  if (reduce) {
    return (
      <span
        ref={wrapRef}
        className="isl-mx__dot"
        data-sounding={!muted && initialPeak > 0.015 ? '1' : '0'}
        data-active={!muted && initialActive ? '1' : '0'}
        aria-hidden="true"
      />
    );
  }

  return (
    <span
      ref={wrapRef}
      className="isl-mx__wave"
      data-sounding={!muted && initialPeak > 0.015 ? '1' : '0'}
      data-active={!muted && initialActive ? '1' : '0'}
      aria-hidden="true"
    >
      <span ref={b0Ref} />
      <span ref={b1Ref} />
      <span ref={b2Ref} />
    </span>
  );
});

interface MixerAppRowProps {
  session: AudioAppSession;
  displayName: string;
  index: number;
  reduce: boolean;
  onCommitVolume: (appId: string, level: number | null, muted: boolean | null) => void;
  onInteractingChange: (active: boolean) => void;
}

const MixerAppRow = memo(function MixerAppRow({
  session,
  displayName,
  index,
  reduce,
  onCommitVolume,
  onInteractingChange,
}: MixerAppRowProps) {
  const { t } = useTranslation();
  const [localPct, setLocalPct] = useState<number | null>(null);
  const [imgFailed, setImgFailed] = useState(false);
  const timerRef = useRef<number | null>(null);
  const pendingRef = useRef<number | null>(null);

  useEffect(() => {
    setImgFailed(false);
  }, [session.icon]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const serverPct = Math.round(Math.max(0, Math.min(1, session.volume)) * 100);
  const shownPct = localPct ?? serverPct;
  const isMuted = session.muted && localPct === null;
  const effectiveFillPct = isMuted ? shownPct : shownPct;

  const pushThrottled = useCallback(
    (pct: number) => {
      const level = Math.max(0, Math.min(1, pct / 100));
      pendingRef.current = level;
      if (timerRef.current === null) {
        onCommitVolume(session.appId, level, level > 0.01 ? false : null);
        pendingRef.current = null;
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          if (pendingRef.current !== null) {
            const tail = pendingRef.current;
            pendingRef.current = null;
            onCommitVolume(session.appId, tail, tail > 0.01 ? false : null);
          }
        }, 28);
      }
    },
    [onCommitVolume, session.appId],
  );

  const finishDrag = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (pendingRef.current !== null) {
      const tail = pendingRef.current;
      pendingRef.current = null;
      onCommitVolume(session.appId, tail, tail > 0.01 ? false : null);
    }
    setLocalPct(null);
    onInteractingChange(false);
  }, [onCommitVolume, onInteractingChange, session.appId]);

  const monogram = (displayName.trim()[0] || '?').toUpperCase();
  const iconSrc = session.icon && !imgFailed ? assetUrl(session.icon) : '';
  const staggerDelay = reduce ? 0 : Math.min(index, 6) * 0.022;

  return (
    <motion.li
      className={`isl-mx__row${isMuted ? ' is-muted' : ''}${session.active && !isMuted ? ' is-sounding' : ''}`}
      initial={reduce ? { opacity: 0 } : { opacity: 0, y: 6 }}
      animate={{
        opacity: 1,
        y: 0,
        transition: { duration: 0.2, delay: staggerDelay, ease: [0.22, 1, 0.36, 1] },
      }}
    >
      <button
        type="button"
        className={`isl-mx__appbtn${isMuted ? ' is-muted' : ''}`}
        aria-pressed={isMuted}
        aria-label={
          isMuted
            ? t('island.ccMixerUnmuteApp', { name: displayName })
            : t('island.ccMixerMuteApp', { name: displayName })
        }
        title={
          isMuted
            ? t('island.ccMixerUnmuteApp', { name: displayName })
            : t('island.ccMixerMuteApp', { name: displayName })
        }
        onClick={() => onCommitVolume(session.appId, null, !session.muted)}
      >
        <span className="isl-mx__iconbox">
          {iconSrc ? (
            <img
              src={iconSrc}
              alt=""
              className="isl-mx__iconimg"
              decoding="async"
              draggable={false}
              onError={() => setImgFailed(true)}
            />
          ) : session.isSystem ? (
            <Volume2 size={14} strokeWidth={2.1} />
          ) : (
            <span className="isl-mx__mono">{monogram}</span>
          )}
        </span>
        <span className="isl-mx__mutebadge" aria-hidden="true">
          <VolumeX size={9} strokeWidth={2.5} />
        </span>
      </button>

      <div className="isl-mx__body">
        <div className="isl-mx__meta">
          <span className="isl-mx__name" title={displayName}>
            {displayName}
          </span>
          <AppLevelWave
            appId={session.appId}
            muted={isMuted}
            initialActive={session.active}
            initialPeak={session.peak}
            reduce={reduce}
          />
          <button
            type="button"
            className={`isl-mx__pct cn-numeric${isMuted ? ' is-muted' : ''}`}
            title={t('island.ccMixerReset')}
            onDoubleClick={() => onCommitVolume(session.appId, 1, false)}
            onClick={() => onCommitVolume(session.appId, null, !session.muted)}
          >
            {isMuted ? t('island.muted') : `${shownPct}%`}
          </button>
        </div>

        <input
          type="range"
          className={`isl-cc__range isl-mx__range${isMuted ? ' is-muted' : ''}`}
          min={0}
          max={100}
          step={1}
          value={effectiveFillPct}
          aria-label={displayName}
          aria-valuetext={isMuted ? t('island.muted') : `${shownPct}%`}
          style={{ '--slider-progress': `${effectiveFillPct}%` } as React.CSSProperties}
          onPointerDown={() => onInteractingChange(true)}
          onPointerUp={finishDrag}
          onPointerCancel={finishDrag}
          onBlur={finishDrag}
          onChange={(e) => {
            const next = Number(e.target.value);
            setLocalPct(next);
            pushThrottled(next);
          }}
        />
      </div>
    </motion.li>
  );
});

export const IslandMixerSubView = memo(function IslandMixerSubView({
  volume,
  muted,
  micMuted,
  onSetVolume,
  onToggleMic,
  onBack,
  onInteractingChange,
}: {
  volume: number;
  muted: boolean;
  micMuted: boolean | null;
  onSetVolume: (level: number | null, muted: boolean | null) => void;
  onToggleMic: () => void;
  onBack: () => void;
  onInteractingChange: (active: boolean) => void;
}) {
  const { t } = useTranslation();
  const reduce = useReducedMotion() ?? false;
  const [sessions, setSessions] = useState<AudioAppSession[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [localMaster, setLocalMaster] = useState<number | null>(null);
  const mountedRef = useRef(true);

  const loadSessions = useCallback(async (showSpinner = false) => {
    if (showSpinner) setRefreshing(true);
    try {
      const list = await island.mixerList();
      if (mountedRef.current) setSessions(list);
    } catch {
      if (mountedRef.current) setSessions([]);
    } finally {
      if (showSpinner && mountedRef.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadSessions(false);
    void island.mixerWatch(true).catch(() => undefined);
    const unsubChange = subscribeMixerSessionChange(() => {
      void loadSessions(false);
    });
    return () => {
      mountedRef.current = false;
      unsubChange();
      void island.mixerWatch(false).catch(() => undefined);
      onInteractingChange(false);
    };
  }, [loadSessions, onInteractingChange]);

  const handleCommitAppVolume = useCallback(
    (appId: string, level: number | null, appMuted: boolean | null) => {
      setSessions((prev) =>
        prev
          ? prev.map((item) =>
              item.appId === appId
                ? {
                    ...item,
                    volume: level !== null ? level : item.volume,
                    muted: appMuted !== null ? appMuted : item.muted,
                  }
                : item,
            )
          : prev,
      );
      void island.mixerSet(appId, level, appMuted).catch(() => {
        void loadSessions(false);
      });
    },
    [loadSessions],
  );

  const handleResetAll = useCallback(async () => {
    setSessions((prev) =>
      prev ? prev.map((item) => ({ ...item, volume: 1, muted: false })) : prev,
    );
    try {
      await island.mixerReset();
    } catch {
      // ignore
    }
    void loadSessions(false);
  }, [loadSessions]);

  const canReset = useMemo(
    () => Boolean(sessions?.some((s) => s.muted || Math.round(s.volume * 100) < 100)),
    [sessions],
  );
  const playingCount = useMemo(
    () => (sessions ?? []).filter((s) => s.active && !s.muted && !s.isSystem).length,
    [sessions],
  );

  const masterPct = Math.round(
    Math.max(0, Math.min(1, localMaster ?? (muted ? 0 : volume))) * 100,
  );
  const MasterIcon = masterPct === 0 ? VolumeX : masterPct < 48 ? Volume1 : Volume2;

  return (
    <motion.div
      key="cc-mixer"
      className="isl-cc__sub isl-mx"
      initial={reduce ? { opacity: 0 } : { opacity: 0, x: 22 }}
      animate={{ opacity: 1, x: 0, transition: { duration: 0.22, ease: [0.22, 1, 0.36, 1] } }}
      exit={
        reduce
          ? { opacity: 0, transition: { duration: 0.1 } }
          : { opacity: 0, x: 20, transition: { duration: 0.13, ease: [0.4, 0, 1, 1] } }
      }
    >
      {/* 顶栏 */}
      <div className="isl-cc__sub-hdr">
        <button
          type="button"
          className="isl-cc__ibtn"
          aria-label={t('island.ccBack')}
          onClick={onBack}
        >
          <ChevronLeft size={15} strokeWidth={2.2} />
        </button>
        <span className="isl-cc__sub-title">{t('island.ccMixer')}</span>
        {playingCount > 0 && (
          <span className="isl-mx__badge cn-numeric">
            <span className="isl-mx__badge-dot" aria-hidden="true" />
            {t('island.ccMixerPlayingCount', { count: playingCount })}
          </span>
        )}
        {canReset && (
          <button
            type="button"
            className="isl-cc__ibtn"
            title={t('island.ccMixerReset')}
            aria-label={t('island.ccMixerReset')}
            onClick={() => void handleResetAll()}
          >
            <RotateCcw size={12.5} strokeWidth={2.15} />
          </button>
        )}
        <button
          type="button"
          className="isl-cc__ibtn"
          aria-label={t('island.ccRefresh')}
          title={t('island.ccRefresh')}
          disabled={refreshing}
          onClick={() => void loadSessions(true)}
        >
          <RefreshCw size={12.5} strokeWidth={2.1} className={refreshing ? 'isl-cc__spin' : undefined} />
        </button>
        <button
          type="button"
          className="isl-cc__ibtn"
          title={t('island.ccOpenSysSettings')}
          aria-label={t('island.ccOpenSysSettings')}
          onClick={() => void island.openSystemPage('apps-volume').catch(() => undefined)}
        >
          <ExternalLink size={12} strokeWidth={2.1} />
        </button>
      </div>

      {/* 固定顶部：主音量 + 麦克风快控条 */}
      <div className="isl-mx__master">
        <button
          type="button"
          className={`isl-mx__mbtn${muted || masterPct === 0 ? ' is-muted' : ''}`}
          aria-pressed={muted || masterPct === 0}
          aria-label={muted ? t('island.unmute') : t('island.muted')}
          title={muted ? t('island.unmute') : t('island.muted')}
          onClick={() => onSetVolume(null, !(muted || masterPct === 0))}
        >
          <MasterIcon size={14} strokeWidth={2.15} />
        </button>
        <span className="isl-mx__mlabel">{t('island.ccMixerMaster')}</span>
        <input
          type="range"
          className="isl-cc__range isl-mx__mrange"
          min={0}
          max={100}
          step={1}
          value={masterPct}
          aria-label={t('island.ccMixerMaster')}
          aria-valuetext={`${masterPct}%`}
          style={{ '--slider-progress': `${masterPct}%` } as React.CSSProperties}
          onPointerDown={() => onInteractingChange(true)}
          onPointerUp={() => {
            setLocalMaster(null);
            onInteractingChange(false);
          }}
          onPointerCancel={() => {
            setLocalMaster(null);
            onInteractingChange(false);
          }}
          onChange={(e) => {
            const next = Number(e.target.value) / 100;
            setLocalMaster(next);
            onSetVolume(next, false);
          }}
        />
        <span className="isl-mx__mpct cn-numeric">{masterPct}%</span>
        <button
          type="button"
          className={`isl-mx__mic${micMuted === true ? ' is-danger' : ''}`}
          disabled={micMuted === null}
          aria-pressed={micMuted === true}
          aria-label={micMuted ? t('island.micUnmute') : t('island.micMute')}
          title={
            micMuted === null
              ? t('island.micUnavailable')
              : micMuted
                ? t('island.micUnmute')
                : t('island.micMute')
          }
          onClick={onToggleMic}
        >
          {micMuted ? <MicOff size={12.5} strokeWidth={2.2} /> : <Mic size={12.5} strokeWidth={2.1} />}
        </button>
      </div>

      {/* 按应用分轨列表 */}
      <div className="isl-cc__sub-body isl-mx__scroll" data-scrollable="true">
        {sessions === null ? (
          <div className="isl-cc__empty">
            <SlidersHorizontal size={18} strokeWidth={1.7} />
            <span>{t('island.ccLoading')}</span>
          </div>
        ) : sessions.length === 0 ? (
          <div className="isl-cc__empty isl-mx__empty">
            <SlidersHorizontal size={18} strokeWidth={1.7} />
            <strong>{t('island.ccMixerEmpty')}</strong>
            <span>{t('island.ccMixerEmptyHint')}</span>
          </div>
        ) : (
          <ul className="isl-mx__list">
            {sessions.map((item, idx) => (
              <MixerAppRow
                key={item.appId}
                session={item}
                displayName={item.isSystem ? t('island.ccMixerSystem') : item.name}
                index={idx}
                reduce={reduce}
                onCommitVolume={handleCommitAppVolume}
                onInteractingChange={onInteractingChange}
              />
            ))}
          </ul>
        )}
      </div>
    </motion.div>
  );
});
