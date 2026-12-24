// 灵动岛一键语音速记胶囊（包 C · ClipFlow 独家生态联动）：
// 复用边缘便签的纯 WebAudio 16kHz PCM/WAV 录制引擎（VoiceRecorderSession），
// 停止后自动落盘并按设置调用 SenseVoice 离线/云端转录，一键生成带语音条的边缘便签。

import './styles/panel-voice.css';

import { Check, Loader2, Mic, Pause, Play, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { notes } from '@/lib/ipc/workspace';
import { formatAudioDuration, formatAudioMarkdownLine } from '@/views/notes/noteAudio';
import { VoiceRecorderSession } from '@/views/notes/voiceRecorder';

const BAR_COUNT = 26;

export function IslandVoiceBar({
  autoTranscribe,
  onSaved,
  onCancel,
}: {
  autoTranscribe: boolean;
  onSaved: (summary: string) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const [stage, setStage] = useState<'recording' | 'paused' | 'saving' | 'error'>('recording');
  const [elapsedSec, setElapsedSec] = useState(0);
  const [bars, setBars] = useState<number[]>(() => Array.from({ length: BAR_COUNT }, () => 10));
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const sessionRef = useRef<VoiceRecorderSession | null>(null);
  const finishingRef = useRef(false);

  const commitRecording = useCallback(async () => {
    const s = sessionRef.current;
    if (!s || finishingRef.current) return;
    finishingRef.current = true;
    const recorded = s.stop();
    sessionRef.current = null;
    URL.revokeObjectURL(recorded.wavUrl);

    if (recorded.durationSec < 0.35) {
      finishingRef.current = false;
      onCancel();
      return;
    }

    setStage('saving');
    try {
      const relPath = await notes.saveAudioBytes(recorded.wavBytes, 'wav');
      let transcript = '';
      if (autoTranscribe) {
        try {
          const res = await notes.transcribeAudio(relPath);
          transcript = (res.text ?? '').trim();
        } catch {
          // 离线或未配置 ASR 时静默降级，仍无损保存语音文件到便签
        }
      }
      const line = formatAudioMarkdownLine({
        relPath,
        durationSec: recorded.durationSec,
        peaks: recorded.peaks,
        transcript,
      });
      const title = transcript
        ? transcript.split(/\r?\n/)[0]!.slice(0, 22)
        : t('island.voiceNoteTitle', { dur: formatAudioDuration(recorded.durationSec) });
      await notes.quickCreate({ title, body: line, openWindow: false });
      onSaved(transcript ? t('island.voiceSavedTranscribed') : t('island.voiceSaved'));
    } catch (err) {
      finishingRef.current = false;
      setStage('error');
      setErrMsg(err instanceof Error ? err.message : String(err));
    }
  }, [autoTranscribe, onCancel, onSaved, t]);

  useEffect(() => {
    let active = true;
    const session = new VoiceRecorderSession();
    sessionRef.current = session;
    void session
      .start({
        onLevel: (level, sec) => {
          if (!active) return;
          setElapsedSec(sec);
          const h = Math.max(10, Math.min(100, Math.round(10 + level * 90)));
          setBars((prev) => [...prev.slice(1), h]);
        },
        onMaxDuration: () => {
          void commitRecording();
        },
        onDeviceLost: () => {
          void commitRecording();
        },
      })
      .catch((err: unknown) => {
        if (!active) return;
        session.cancel();
        sessionRef.current = null;
        setStage('error');
        const msg = err instanceof Error ? err.message : String(err);
        setErrMsg(
          msg.toLowerCase().includes('denied') || msg.toLowerCase().includes('permission')
            ? t('island.voicePermDenied')
            : msg,
        );
      });

    return () => {
      active = false;
      sessionRef.current?.cancel();
      sessionRef.current = null;
    };
    // 仅在打开胶囊时启动一次录制
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const togglePause = (e: React.MouseEvent) => {
    e.stopPropagation();
    const s = sessionRef.current;
    if (!s) return;
    if (stage === 'recording') {
      s.pause();
      setStage('paused');
    } else if (stage === 'paused') {
      s.resume();
      setStage('recording');
    }
  };

  return (
    <div className="isl-vbar" onClick={(e) => e.stopPropagation()}>
      {stage === 'error' ? (
        <div className="isl-vbar__err">
          <Mic size={14} strokeWidth={2.2} style={{ color: '#ff453a', flexShrink: 0 }} />
          <span>{errMsg || t('island.voiceFailed')}</span>
          <button type="button" className="isl-vbar__btn" onClick={onCancel} aria-label={t('island.close')}>
            <X size={13} strokeWidth={2.4} />
          </button>
        </div>
      ) : stage === 'saving' ? (
        <div className="isl-vbar__saving">
          <Loader2 size={14} strokeWidth={2.2} className="isl-spin" />
          <span>{autoTranscribe ? t('island.voiceTranscribing') : t('island.voiceSaving')}</span>
        </div>
      ) : (
        <>
          <div className="isl-vbar__lead">
            <i className={`isl-vbar__dot${stage === 'paused' ? ' is-paused' : ''}`} />
            <span className="isl-vbar__time cn-numeric">{formatAudioDuration(elapsedSec)}</span>
          </div>

          <div className={`isl-vbar__wave${stage === 'paused' ? ' is-paused' : ''}`} aria-hidden="true">
            {bars.map((h, i) => (
              <i key={i} style={{ height: `${Math.max(14, h)}%` }} />
            ))}
          </div>

          <div className="isl-vbar__acts">
            <button
              type="button"
              className="isl-vbar__btn"
              onClick={togglePause}
              title={stage === 'recording' ? t('island.pause') : t('island.resume')}
              aria-label={stage === 'recording' ? t('island.pause') : t('island.resume')}
            >
              {stage === 'recording' ? <Pause size={12} strokeWidth={2.4} /> : <Play size={12} fill="currentColor" strokeWidth={0} />}
            </button>
            <button
              type="button"
              className="isl-vbar__btn is-commit"
              onClick={() => void commitRecording()}
              title={t('island.voiceSaveBtn')}
              aria-label={t('island.voiceSaveBtn')}
            >
              <Check size={13} strokeWidth={2.8} />
            </button>
            <button
              type="button"
              className="isl-vbar__btn"
              onClick={() => {
                sessionRef.current?.cancel();
                sessionRef.current = null;
                onCancel();
              }}
              title={t('island.cancel')}
              aria-label={t('island.cancel')}
            >
              <X size={12} strokeWidth={2.4} />
            </button>
          </div>
        </>
      )}
    </div>
  );
}
