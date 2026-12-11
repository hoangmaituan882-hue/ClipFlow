// 1:1 复刻参考视频的物理声波录音胶囊（NoteVoiceRecorder）：
// - 闲置药丸 `● 录音` → 弹簧横向舒展为双胶囊 `[ 0:00  ····|||····  ⏸ ] + (■)`；
// - Odometer 纵向滚轮数字计时（仅变化位平滑上下滚动，回放归零同样滚轮翻转）；
// - 居中对称墨色点阵声波：静音呈细圆点，发声上下对称生长；暂停时整条声波淡灰冻结，续录复墨接着走；
// - 停止后右侧圆钮 `[ ■ ]` 变形为 `[ ✓ ]`，支持双色墨迹进度回放与点击/拖拽波形定位，点 `[ ✓ ]` 落纸并触发转录。

import './note-voice.css';

import { Check, Pause, Play, Square, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { formatAudioDuration } from './noteAudio';
import {
  MAX_RECORD_SECONDS,
  VoiceRecorderSession,
  type RecordedVoiceClip,
} from './voiceRecorder';

const LIVE_BAR_COUNT = 34;
const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'] as const;

/** 1:1 复刻参考视频的纵向滚轮里程表计时器（如 0:00 → 0:01 → 0:02） */
export function OdometerTime({ seconds, className }: { seconds: number; className?: string }) {
  const formatted = formatAudioDuration(seconds);
  return (
    <span className={`hmn-odo-time${className ? ` ${className}` : ''}`} aria-label={formatted}>
      {Array.from(formatted).map((ch, idx) => {
        if (ch >= '0' && ch <= '9') {
          const digit = Number(ch);
          return (
            <span key={idx} className="hmn-odo-slot" aria-hidden="true">
              <span
                className="hmn-odo-reel"
                style={{ transform: `translate3d(0, ${-digit * 10}%, 0)` }}
              >
                {DIGITS.map((d) => (
                  <span key={d} className="hmn-odo-digit">
                    {d}
                  </span>
                ))}
              </span>
            </span>
          );
        }
        return (
          <span key={idx} className="hmn-odo-sep" aria-hidden="true">
            {ch}
          </span>
        );
      })}
    </span>
  );
}

export type RecorderStage = 'idle' | 'recording' | 'paused' | 'review';

export interface NoteVoiceRecorderProps {
  /** 打开后自动从闲置药丸弹簧展开进入录音态（零多余点击，保留完整开场形变动效） */
  autoStart?: boolean;
  onCommit: (clip: RecordedVoiceClip) => void;
  onClose: () => void;
}

export function NoteVoiceRecorder({
  autoStart = true,
  onCommit,
  onClose,
}: NoteVoiceRecorderProps) {
  const [stage, setStage] = useState<RecorderStage>('idle');
  const [elapsedSec, setElapsedSec] = useState(0);
  const [liveBars, setLiveBars] = useState<number[]>(() =>
    Array.from({ length: LIVE_BAR_COUNT }, () => 8),
  );
  const [clip, setClip] = useState<RecordedVoiceClip | null>(null);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [previewTime, setPreviewTime] = useState(0);
  const [closing, setClosing] = useState(false);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const sessionRef = useRef<VoiceRecorderSession | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const rafPlayRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const waveTrackRef = useRef<HTMLDivElement>(null);
  const committedRef = useRef(false);

  const stopPreviewAudio = useCallback(() => {
    if (rafPlayRef.current !== null) {
      window.cancelAnimationFrame(rafPlayRef.current);
      rafPlayRef.current = null;
    }
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
    }
    setPreviewPlaying(false);
  }, []);

  const finalizeToReview = useCallback((reason?: string) => {
    const s = sessionRef.current;
    if (!s) return;
    const recorded = s.stop();
    sessionRef.current = null;
    if (recorded.durationSec < 0.35) {
      URL.revokeObjectURL(recorded.wavUrl);
      setStage('idle');
      setElapsedSec(0);
      setNoticeMsg('录音时间过短，请重试');
      return;
    }
    setClip(recorded);
    setElapsedSec(recorded.durationSec);
    setPreviewTime(0);
    setPreviewPlaying(false);
    setNoticeMsg(reason ?? null);
    setStage('review');
  }, []);

  const startRecording = useCallback(async () => {
    setErrorMsg(null);
    setNoticeMsg(null);
    stopPreviewAudio();
    if (clip) {
      URL.revokeObjectURL(clip.wavUrl);
      setClip(null);
    }
    sessionRef.current?.cancel();
    const session = new VoiceRecorderSession();
    sessionRef.current = session;
    setElapsedSec(0);
    setLiveBars(Array.from({ length: LIVE_BAR_COUNT }, () => 8));
    setStage('recording');

    try {
      await session.start({
        onLevel: (level, sec) => {
          setElapsedSec(sec);
          const h = Math.max(8, Math.min(100, Math.round(8 + level * 92)));
          setLiveBars((prev) => [...prev.slice(1), h]);
        },
        onMaxDuration: () => {
          finalizeToReview('已达 5 分钟单条上限，可先试听后保存');
        },
        onDeviceLost: () => {
          finalizeToReview('麦克风已断开，已保留当前录音');
        },
      });
    } catch (err) {
      session.cancel();
      sessionRef.current = null;
      setStage('idle');
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(
        msg.toLowerCase().includes('denied') || msg.toLowerCase().includes('permission')
          ? '未获得麦克风权限，请在系统隐私设置中允许应用访问麦克风'
          : `无法开启麦克风：${msg}`,
      );
    }
  }, [clip, finalizeToReview, stopPreviewAudio]);

  // 首次挂载：先渲染 1 帧紧凑药丸，再弹性舒展进入录音，完整呈现参考视频的弹簧形变动效
  useEffect(() => {
    if (!autoStart) return;
    const id = window.setTimeout(() => {
      void startRecording();
    }, 48);
    return () => window.clearTimeout(id);
    // 仅在首次挂载触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    return () => {
      sessionRef.current?.cancel();
      sessionRef.current = null;
      if (rafPlayRef.current !== null) window.cancelAnimationFrame(rafPlayRef.current);
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.src = '';
      }
    };
  }, []);

  // clip 卸载时释放 ObjectURL（若已提交给父组件也立即释放，因为父组件用的是 wavBytes）
  const clipUrlRef = useRef<string | null>(null);
  clipUrlRef.current = clip?.wavUrl ?? null;
  useEffect(() => {
    return () => {
      if (clipUrlRef.current) URL.revokeObjectURL(clipUrlRef.current);
    };
  }, []);

  const handleTogglePause = useCallback(() => {
    const s = sessionRef.current;
    if (!s) return;
    if (stage === 'recording') {
      s.pause();
      setStage('paused');
    } else if (stage === 'paused') {
      s.resume();
      setStage('recording');
    }
  }, [stage]);

  const handleStopToReview = useCallback(() => {
    finalizeToReview();
  }, [finalizeToReview]);

  const startPlaybackLoop = useCallback(() => {
    const tick = () => {
      const a = audioRef.current;
      if (!a || a.paused) {
        rafPlayRef.current = null;
        return;
      }
      setPreviewTime(a.currentTime);
      rafPlayRef.current = window.requestAnimationFrame(tick);
    };
    if (rafPlayRef.current !== null) window.cancelAnimationFrame(rafPlayRef.current);
    rafPlayRef.current = window.requestAnimationFrame(tick);
  }, []);

  const handleTogglePreviewPlay = useCallback(() => {
    if (!clip) return;
    let a = audioRef.current;
    if (!a || a.src !== clip.wavUrl) {
      if (a) a.pause();
      a = new Audio(clip.wavUrl);
      a.onended = () => {
        if (rafPlayRef.current !== null) {
          window.cancelAnimationFrame(rafPlayRef.current);
          rafPlayRef.current = null;
        }
        setPreviewPlaying(false);
        setPreviewTime(0);
      };
      audioRef.current = a;
    }

    if (previewPlaying) {
      a.pause();
      if (rafPlayRef.current !== null) {
        window.cancelAnimationFrame(rafPlayRef.current);
        rafPlayRef.current = null;
      }
      setPreviewPlaying(false);
    } else {
      if (a.currentTime >= (clip.durationSec - 0.08)) {
        a.currentTime = 0;
        setPreviewTime(0);
      }
      void a
        .play()
        .then(() => {
          setPreviewPlaying(true);
          startPlaybackLoop();
        })
        .catch(() => undefined);
    }
  }, [clip, previewPlaying, startPlaybackLoop]);

  const handleScrubPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (stage !== 'review' || !clip) return;
      const track = waveTrackRef.current;
      if (!track) return;
      e.preventDefault();
      track.setPointerCapture(e.pointerId);

      const seekAt = (clientX: number) => {
        const rect = track.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
        const nextT = ratio * clip.durationSec;
        setPreviewTime(nextT);
        if (audioRef.current) {
          audioRef.current.currentTime = nextT;
        }
      };

      seekAt(e.clientX);
      const onMove = (ev: PointerEvent) => seekAt(ev.clientX);
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [clip, stage],
  );

  const handleConfirm = useCallback(() => {
    if (!clip || committedRef.current) return;
    committedRef.current = true;
    stopPreviewAudio();
    const committedClip = clip;
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onCommit(committedClip);
    }, 175);
  }, [clip, onCommit, stopPreviewAudio]);

  const handleDiscard = useCallback(() => {
    if (closing) return;
    stopPreviewAudio();
    sessionRef.current?.cancel();
    sessionRef.current = null;
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, 160);
  }, [closing, onClose, stopPreviewAudio]);

  // 键盘快捷操控（焦点不在输入框时）：Space 暂停/续录或试听，Enter 审核态直接确认保存
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, [contenteditable="true"]')) return;
      if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (stage === 'recording' || stage === 'paused') {
          e.preventDefault();
          handleTogglePause();
        } else if (stage === 'review') {
          e.preventDefault();
          handleTogglePreviewPlay();
        }
      } else if (e.key === 'Enter' && stage === 'review' && !e.isComposing) {
        e.preventDefault();
        handleConfirm();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        handleDiscard();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleConfirm, handleDiscard, handleTogglePause, handleTogglePreviewPlay, stage]);

  const isExpanded = stage !== 'idle';
  const displayedSeconds =
    stage === 'review' ? (previewPlaying || previewTime > 0 ? previewTime : clip?.durationSec ?? elapsedSec) : elapsedSec;

  const progressRatio = useMemo(() => {
    if (stage !== 'review' || !clip || clip.durationSec <= 0) return 0;
    if (!previewPlaying && previewTime <= 0.01) return 1; // 停止审核初始态：全墨色展示已录波形（1:1 视频 00:04）
    return Math.max(0, Math.min(1, previewTime / clip.durationSec));
  }, [clip, previewPlaying, previewTime, stage]);

  const bars = stage === 'review' && clip ? clip.peaks : liveBars;

  const remainingWarn =
    stage === 'recording' && MAX_RECORD_SECONDS - elapsedSec <= 15
      ? `还可录 ${Math.max(1, Math.ceil(MAX_RECORD_SECONDS - elapsedSec))} 秒`
      : null;

  return (
    <div
      className={`hmn-voice-rec-dock${isExpanded ? ' is-expanded' : ''}${closing ? ' is-closing' : ''}`}
      role="region"
      aria-label="语音录音"
    >
      <div className="hmn-voice-rec-row">
        {stage === 'idle' ? (
          <>
            <button
              type="button"
              className="hmn-voice-pill-idle"
              onClick={() => void startRecording()}
            >
              <span className="hmn-voice-rec-dot" aria-hidden="true" />
              <span>录音</span>
            </button>
            <button
              type="button"
              className="hmn-voice-idle-close"
              data-tip="关闭"
              data-tip-side="top"
              aria-label="关闭录音"
              onClick={handleDiscard}
            >
              <X size={13} strokeWidth={2.2} aria-hidden="true" />
            </button>
          </>
        ) : (
          <>
            <div
              className={`hmn-voice-capsule${stage === 'paused' ? ' is-paused' : ''}${
                stage === 'review' ? ' is-review' : ''
              }`}
            >
              <button
                type="button"
                className="hmn-voice-discard-btn"
                data-tip="取消"
                data-tip-side="top"
                aria-label="取消录音"
                onClick={handleDiscard}
              >
                <X size={11.5} strokeWidth={2.2} aria-hidden="true" />
              </button>

              <OdometerTime seconds={displayedSeconds} className="hmn-voice-capsule__timer" />

              <div
                ref={waveTrackRef}
                className={`hmn-voice-wave${stage === 'review' ? ' is-scrubbable' : ' is-live'}`}
                onPointerDown={handleScrubPointerDown}
                aria-hidden="true"
              >
                {bars.map((val, idx) => {
                  const isFilled =
                    stage === 'recording'
                      ? val > 10
                      : stage === 'paused'
                        ? false
                        : (idx + 0.5) / bars.length <= progressRatio;
                  return (
                    <span
                      key={idx}
                      className={`hmn-voice-wave__bar${isFilled ? ' is-ink' : ''}`}
                      style={{ height: `${Math.max(12, val)}%` }}
                    />
                  );
                })}
              </div>

              <button
                type="button"
                className="hmn-voice-capsule__ctrl"
                data-tip={
                  stage === 'recording'
                    ? '暂停'
                    : stage === 'paused'
                      ? '继续'
                      : previewPlaying
                        ? '暂停'
                        : '试听'
                }
                data-tip-side="top"
                aria-label={
                  stage === 'recording'
                    ? '暂停录音'
                    : stage === 'paused'
                      ? '继续录音'
                      : previewPlaying
                        ? '暂停试听'
                        : '试听录音'
                }
                onClick={stage === 'review' ? handleTogglePreviewPlay : handleTogglePause}
              >
                {stage === 'recording' || (stage === 'review' && previewPlaying) ? (
                  <Pause
                    key="pause"
                    className="hmn-voice-icon-morph"
                    size={13.5}
                    fill="currentColor"
                    strokeWidth={0}
                    aria-hidden="true"
                  />
                ) : (
                  <Play
                    key="play"
                    className="hmn-voice-icon-morph"
                    size={13.5}
                    fill="currentColor"
                    strokeWidth={0}
                    style={{ marginLeft: 1 }}
                    aria-hidden="true"
                  />
                )}
              </button>
            </div>

            <button
              type="button"
              className={`hmn-voice-orb-btn${stage === 'review' ? ' is-confirm' : ''}`}
              data-tip={stage === 'review' ? '保存录音' : '停止'}
              data-tip-side="top"
              aria-label={stage === 'review' ? '保存录音' : '停止录音'}
              onClick={stage === 'review' ? handleConfirm : handleStopToReview}
            >
              {stage === 'review' ? (
                <Check
                  key="check"
                  className="hmn-voice-icon-morph"
                  size={15}
                  strokeWidth={2.4}
                  aria-hidden="true"
                />
              ) : (
                <Square
                  key="stop"
                  className="hmn-voice-icon-morph"
                  size={11}
                  fill="currentColor"
                  strokeWidth={0}
                  aria-hidden="true"
                />
              )}
            </button>
          </>
        )}
      </div>

      {(remainingWarn || noticeMsg) && !errorMsg && (
        <div className="hmn-voice-rec-notice" role="status">
          {remainingWarn ?? noticeMsg}
        </div>
      )}

      {errorMsg && (
        <div className="hmn-voice-rec-error" role="alert">
          <span>{errorMsg}</span>
          <button type="button" className="hmn-voice-rec-error__close" onClick={handleDiscard}>
            关闭
          </button>
        </div>
      )}
    </div>
  );
}
