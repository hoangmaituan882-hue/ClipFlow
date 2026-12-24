// 便签纸面语音附注列（NoteVoiceDeck · 方案 B）：
// - 每条录音呈纸面墨色声波磁带条：播放/暂停、拖拽波形定位、滚轮计时、1×/1.5× 变速、悬停无空位滑出删除钮；
// - 转录文本折叠在语音条下方，工具栏默认隐藏为轻巧 `···` 按钮按需展开，保持便签纸面克制纯净；
// - 「写入正文 / 转待办 / 转提醒」直接附着在该条语音正下方（可原生编辑/勾选/活字提醒）；
// - 任何转录 / AI 润色 / 播放失败绝不覆盖原文或锁死抽屉，始终提供对应「重试」与「返回」退路。

import './note-voice.css';

import {
  Bell,
  Check,
  ChevronDown,
  Copy,
  CornerDownLeft,
  FileText,
  GripVertical,
  ListTodo,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { capture } from '@/lib/ipc/capture';
import { notes } from '@/lib/ipc/workspace';
import { assetUrl, loadDataDir } from '@/lib/platform';
import type { KnownAppEntry, NoteTrigger } from '@/lib/types';

import { NoteMarkdown } from './NoteMarkdownView';
import { NoteRichEditor } from './NoteRichEditor';
import {
  detectVoiceReminderCue,
  transcriptToTodoLines,
  type NoteAudioItem,
} from './noteAudio';
import { toggleTodoLine } from './noteMarkdown';
import type { CanvasObstacleBox, FloatObstacleRect } from './notePretextWrap';
import { OdometerTime } from './NoteVoiceRecorder';

export interface NoteVoiceDeckProps {
  audios: NoteAudioItem[];
  /** 正在转录中的音频 relPath 集合 */
  transcribingPaths?: Set<string>;
  /** 各音频最近一次转录错误提示 */
  transcribeErrors?: Record<string, string>;
  /** 清除某条音频的转录错误提示（让用户点击「返回」或收起抽屉后彻底退出错误态） */
  onDismissTranscribeError?: (relPath: string) => void;
  /** 刚刚转录完成自动展开的音频 relPath */
  autoExpandPath?: string | null;
  /** 正在录制新语音时暂停当前回放，防止播放声串入麦克风 */
  suspendPlayback?: boolean;
  readOnly?: boolean;
  /** 语音下方附属正文沿用当前便签的字体 / 字号 / 字重 / 预览态与提醒上下文 */
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: number;
  previewMode?: boolean;
  triggers?: NoteTrigger[];
  knownApps?: KnownAppEntry[];
  onRequestKnownApps?: () => void;
  onTriggerAction?: (
    id: string,
    action: 'pause' | 'resume' | 'snooze' | 'complete' | 'rearm' | 'dismiss',
    deltaMs?: number,
  ) => void;
  onPasteImages?: (files: File[]) => void;
  onBlurAttached?: () => void;
  onDoubleClickPreview?: () => void;
  onUpdateAudio?: (relPath: string, patch: Partial<NoteAudioItem>) => void;
  onDeleteAudio?: (relPath: string) => void;
  onRetryTranscribe?: (relPath: string) => void;
  onInsertText?: (text: string) => void;
  onInsertTodo?: (todoMarkdown: string) => void;
  onInsertReminder?: (reminderLine: string) => void;
  /** 拖拽/缩放自由画布语音块时通知父窗暂缓失焦关闭 */
  onDragActiveChange?: (active: boolean) => void;
  /** 拖拽/缩放自由画布语音块时推送实时障碍矩形给 Pretext 120fps 避让预览 */
  onLiveWrapPreview?: (obstacle: FloatObstacleRect | null) => void;
  /** 向父窗汇报所有已落位的自由画布语音块实时边界（含展开文字抽屉高度），供编辑区动态避让 */
  onFreeObstaclesChange?: (boxes: CanvasObstacleBox[]) => void;
}

/** 将 40 根波形采样平滑浓缩到紧凑小胶囊所需的 `targetCount` 根，保留最高能量起伏。 */
function downsamplePeaks(peaks: number[], targetCount: number): number[] {
  if (peaks.length <= targetCount) return peaks;
  const out: number[] = [];
  const step = peaks.length / targetCount;
  for (let i = 0; i < targetCount; i += 1) {
    const s = Math.floor(i * step);
    const e = Math.max(s + 1, Math.floor((i + 1) * step));
    let maxV = 12;
    for (let j = s; j < e && j < peaks.length; j += 1) {
      if (peaks[j]! > maxV) maxV = peaks[j]!;
    }
    out.push(maxV);
  }
  return out;
}

/** 按波形轨道实测像素宽度动态重采样声波柱，确保从 128px 迷你胶囊到 500px 宽条均首尾完整且永不溢出重叠。 */
const VoiceWaveTrack = memo(function VoiceWaveTrack({
  peaks,
  isPlaying,
  progress,
  fallbackCount,
  onPointerDown,
}: {
  peaks: number[];
  isPlaying: boolean;
  progress: number;
  fallbackCount: number;
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [barCount, setBarCount] = useState(() => Math.min(peaks.length, fallbackCount));

  useLayoutEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    let rafId: number | null = null;
    const measure = () => {
      const w = el.clientWidth;
      if (w <= 0) return;
      const fit = Math.max(4, Math.min(peaks.length, Math.floor((w + 2) / 4)));
      setBarCount((prev) => (prev === fit ? prev : fit));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [peaks.length]);

  const bars = useMemo(() => downsamplePeaks(peaks, barCount), [peaks, barCount]);

  return (
    <div
      ref={trackRef}
      className="hmn-voice-strip__wave"
      onPointerDown={onPointerDown}
      aria-hidden="true"
    >
      {bars.map((val, idx) => {
        const filled = isPlaying ? (idx + 0.5) / bars.length <= progress : true;
        return (
          <span
            key={idx}
            className={`hmn-voice-wave__bar${filled ? ' is-ink' : ''}`}
            style={{ height: `${Math.max(14, val)}%` }}
          />
        );
      })}
    </div>
  );
});

interface VoiceLiveDrag {
  relPath: string;
  leftPx: number;
  topPx: number;
  widthPx: number;
  widthPct: number;
  tiltDeg: number;
}

export function NoteVoiceDeck({
  audios,
  transcribingPaths,
  transcribeErrors,
  onDismissTranscribeError,
  autoExpandPath,
  suspendPlayback = false,
  readOnly = false,
  fontFamily = 'inherit',
  fontSize = 15,
  fontWeight = 400,
  previewMode = false,
  triggers,
  knownApps,
  onRequestKnownApps,
  onTriggerAction,
  onPasteImages,
  onBlurAttached,
  onDoubleClickPreview,
  onUpdateAudio,
  onDeleteAudio,
  onRetryTranscribe,
  onInsertText,
  onInsertTodo,
  onInsertReminder,
  onDragActiveChange,
  onLiveWrapPreview,
  onFreeObstaclesChange,
}: NoteVoiceDeckProps) {
  const [dataReady, setDataReady] = useState(false);
  const [playingPath, setPlayingPath] = useState<string | null>(null);
  const [playTime, setPlayTime] = useState(0);
  const [speed, setSpeed] = useState<1 | 1.5>(1);
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});
  const [toolsOpenMap, setToolsOpenMap] = useState<Record<string, boolean>>({});
  const [polishingPath, setPolishingPath] = useState<string | null>(null);
  const [polishErrors, setPolishErrors] = useState<Record<string, string>>({});
  const [playErrors, setPlayErrors] = useState<Record<string, string>>({});
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');
  const [rawBackupMap, setRawBackupMap] = useState<Record<string, string>>({});
  const [feedbackKey, setFeedbackKey] = useState<string | null>(null);
  const [focusedAttachedPath, setFocusedAttachedPath] = useState<string | null>(null);
  const [liveWidthMap, setLiveWidthMap] = useState<Record<string, number>>({});
  const [liveLeftPctMap, setLiveLeftPctMap] = useState<Record<string, number>>({});
  const [resizingPath, setResizingPath] = useState<string | null>(null);
  const [liveDrag, setLiveDrag] = useState<VoiceLiveDrag | null>(null);
  const [justLandedPath, setJustLandedPath] = useState<string | null>(null);

  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const landTimerRef = useRef<number | null>(null);
  const prevTranscribeErrKeysRef = useRef<Set<string>>(new Set());
  const freeItemElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const liveOverrideObRef = useRef<{ relPath: string; box: CanvasObstacleBox } | null>(null);
  const onFreeObstaclesRef = useRef(onFreeObstaclesChange);
  onFreeObstaclesRef.current = onFreeObstaclesChange;

  useEffect(() => {
    void loadDataDir().then(() => setDataReady(true));
  }, []);

  useEffect(() => {
    if (!autoExpandPath) return;
    setExpandedMap((prev) => ({ ...prev, [autoExpandPath]: true }));
  }, [autoExpandPath]);

  // 新的转录失败出现时自动展开该条抽屉一次，但绝不锁死折叠或返回按钮
  useEffect(() => {
    const keys = Object.keys(transcribeErrors ?? {});
    const prev = prevTranscribeErrKeysRef.current;
    const newlyAdded = keys.filter((k) => !prev.has(k));
    prevTranscribeErrKeysRef.current = new Set(keys);
    if (newlyAdded.length === 0) return;
    setExpandedMap((m) => {
      const next = { ...m };
      for (const k of newlyAdded) next[k] = true;
      return next;
    });
  }, [transcribeErrors]);

  useEffect(() => {
    if (!suspendPlayback) return;
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (audioElRef.current && !audioElRef.current.paused) {
      audioElRef.current.pause();
    }
    setPlayingPath(null);
  }, [suspendPlayback]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
      if (landTimerRef.current !== null) window.clearTimeout(landTimerRef.current);
      if (audioElRef.current) {
        audioElRef.current.pause();
        audioElRef.current.src = '';
      }
    };
  }, []);

  const flashFeedback = useCallback((key: string) => {
    setFeedbackKey(key);
    if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = window.setTimeout(() => {
      feedbackTimerRef.current = null;
      setFeedbackKey(null);
    }, 1350);
  }, []);

  const startRaf = useCallback(() => {
    const tick = () => {
      const el = audioElRef.current;
      if (!el || el.paused) {
        rafRef.current = null;
        return;
      }
      setPlayTime(el.currentTime);
      rafRef.current = window.requestAnimationFrame(tick);
    };
    if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
    rafRef.current = window.requestAnimationFrame(tick);
  }, []);

  const handleTogglePlay = useCallback(
    (item: NoteAudioItem) => {
      if (!dataReady) return;
      const src = assetUrl(item.relPath);
      if (!src) return;

      if (playingPath === item.relPath && audioElRef.current && !audioElRef.current.paused) {
        audioElRef.current.pause();
        if (rafRef.current !== null) {
          window.cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        setPlayingPath(null);
        return;
      }

      if (audioElRef.current) {
        audioElRef.current.pause();
      }
      const el = new Audio(src);
      el.playbackRate = speed;
      el.onerror = () => {
        if (rafRef.current !== null) {
          window.cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        setPlayingPath(null);
        setPlayErrors((prev) => ({ ...prev, [item.relPath]: '音频文件暂不可用' }));
        setExpandedMap((prev) => ({ ...prev, [item.relPath]: true }));
      };
      el.onended = () => {
        if (rafRef.current !== null) {
          window.cancelAnimationFrame(rafRef.current);
          rafRef.current = null;
        }
        setPlayingPath(null);
        setPlayTime(0);
      };
      audioElRef.current = el;
      setPlayTime(0);
      setPlayErrors((prev) => {
        if (!(item.relPath in prev)) return prev;
        const next = { ...prev };
        delete next[item.relPath];
        return next;
      });
      void el
        .play()
        .then(() => {
          setPlayingPath(item.relPath);
          startRaf();
        })
        .catch(() => {
          setPlayingPath(null);
          setPlayErrors((prev) => ({ ...prev, [item.relPath]: '无法播放该音频文件' }));
          setExpandedMap((prev) => ({ ...prev, [item.relPath]: true }));
        });
    },
    [dataReady, playingPath, speed, startRaf],
  );

  const handleCycleSpeed = useCallback(() => {
    const next: 1 | 1.5 = speed === 1 ? 1.5 : 1;
    setSpeed(next);
    if (audioElRef.current) {
      audioElRef.current.playbackRate = next;
    }
  }, [speed]);

  const handleScrub = useCallback(
    (item: NoteAudioItem, e: React.PointerEvent<HTMLDivElement>) => {
      if (!dataReady || item.durationSec <= 0) return;
      const track = e.currentTarget;
      e.preventDefault();
      track.setPointerCapture(e.pointerId);

      const applySeek = (clientX: number) => {
        const rect = track.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
        const t = ratio * item.durationSec;
        if (playingPath === item.relPath && audioElRef.current) {
          audioElRef.current.currentTime = t;
          setPlayTime(t);
        } else {
          const src = assetUrl(item.relPath);
          if (!src) return;
          if (audioElRef.current) audioElRef.current.pause();
          const el = new Audio(src);
          el.playbackRate = speed;
          el.currentTime = t;
          el.onended = () => {
            if (rafRef.current !== null) {
              window.cancelAnimationFrame(rafRef.current);
              rafRef.current = null;
            }
            setPlayingPath(null);
            setPlayTime(0);
          };
          audioElRef.current = el;
          setPlayTime(t);
          void el
            .play()
            .then(() => {
              setPlayingPath(item.relPath);
              startRaf();
            })
            .catch(() => undefined);
        }
      };

      applySeek(e.clientX);
      const onMove = (ev: PointerEvent) => {
        const rect = track.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
        const t = ratio * item.durationSec;
        if (audioElRef.current) {
          audioElRef.current.currentTime = t;
          setPlayTime(t);
        }
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [dataReady, playingPath, speed, startRaf],
  );

  const handlePolish = useCallback(
    async (item: NoteAudioItem) => {
      if (!item.transcript.trim() || polishingPath) return;
      setPolishingPath(item.relPath);
      setPolishErrors((prev) => {
        const next = { ...prev };
        delete next[item.relPath];
        return next;
      });
      const prevRaw = rawBackupMap[item.relPath] ?? item.transcript;
      try {
        const polished = await notes.polishTranscript(item.transcript);
        if (polished && polished !== item.transcript) {
          setRawBackupMap((prev) => ({ ...prev, [item.relPath]: prevRaw }));
          onUpdateAudio?.(item.relPath, { transcript: polished, polished: true });
          flashFeedback(`polish:${item.relPath}`);
        }
      } catch (err) {
        setPolishErrors((prev) => ({
          ...prev,
          [item.relPath]: err instanceof Error ? err.message : String(err),
        }));
        setExpandedMap((prev) => ({ ...prev, [item.relPath]: true }));
      } finally {
        setPolishingPath(null);
      }
    },
    [flashFeedback, onUpdateAudio, polishingPath, rawBackupMap],
  );

  const dismissError = useCallback(
    (kind: 'play' | 'polish' | 'transcribe', relPath: string, hasTranscript: boolean) => {
      if (kind === 'play') {
        setPlayErrors((prev) => {
          if (!(relPath in prev)) return prev;
          const next = { ...prev };
          delete next[relPath];
          return next;
        });
      } else if (kind === 'polish') {
        setPolishErrors((prev) => {
          if (!(relPath in prev)) return prev;
          const next = { ...prev };
          delete next[relPath];
          return next;
        });
      } else {
        onDismissTranscribeError?.(relPath);
      }
      if (!hasTranscript) {
        setExpandedMap((prev) => ({ ...prev, [relPath]: false }));
      }
    },
    [onDismissTranscribeError],
  );

  const appendToVoiceBelow = useCallback(
    (
      item: NoteAudioItem,
      text: string,
      fallback?: (s: string) => void,
      collapseDrawer = true,
    ) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (onUpdateAudio) {
        const existing = (item.noteBelow ?? '').replace(/\s+$/, '');
        // 若刚刚已经把同一句写入下方正文，不重复叠写两遍
        if (existing !== trimmed) {
          const nextBelow = existing ? `${existing}\n${trimmed}` : trimmed;
          onUpdateAudio(item.relPath, { noteBelow: nextBelow });
        }
        if (collapseDrawer) {
          setToolsOpenMap((prev) => ({ ...prev, [item.relPath]: false }));
          setExpandedMap((prev) => ({ ...prev, [item.relPath]: false }));
        }
      } else {
        fallback?.(trimmed);
      }
    },
    [onUpdateAudio],
  );

  const handleRevertPolish = useCallback(
    (item: NoteAudioItem) => {
      const raw = rawBackupMap[item.relPath];
      if (!raw) return;
      onUpdateAudio?.(item.relPath, { transcript: raw, polished: false });
      setRawBackupMap((prev) => {
        const next = { ...prev };
        delete next[item.relPath];
        return next;
      });
    },
    [onUpdateAudio, rawBackupMap],
  );

  const beginEditTranscript = useCallback((item: NoteAudioItem) => {
    setEditingPath(item.relPath);
    setEditingDraft(item.transcript);
    setExpandedMap((prev) => ({ ...prev, [item.relPath]: true }));
  }, []);

  const commitEditTranscript = useCallback(
    (relPath: string, original: string) => {
      const cleaned = editingDraft.trim();
      setEditingPath(null);
      if (cleaned !== original.trim()) {
        onUpdateAudio?.(relPath, { transcript: cleaned });
      }
    },
    [editingDraft, onUpdateAudio],
  );

  const itemsWithHints = useMemo(
    () =>
      audios.map((item) => ({
        item,
        reminder: item.transcript ? detectVoiceReminderCue(item.transcript) : null,
      })),
    [audios],
  );

  const reportFreeObstacles = useCallback(() => {
    const cb = onFreeObstaclesRef.current;
    if (!cb) return;
    const override = liveOverrideObRef.current;
    const boxes: CanvasObstacleBox[] = [];
    for (const [relPath, el] of freeItemElsRef.current.entries()) {
      if (override && override.relPath === relPath) continue;
      if (!el.isConnected) continue;
      boxes.push({
        id: `voice:${relPath}`,
        left: el.offsetLeft,
        top: el.offsetTop,
        width: el.offsetWidth,
        height: el.offsetHeight,
        gapX: 10,
        gapY: 6,
      });
    }
    if (override) {
      boxes.push(override.box);
    }
    cb(boxes);
  }, []);

  const freeVoiceSig = useMemo(
    () =>
      audios
        .filter((a) => a.xPct !== undefined && a.yPx !== undefined)
        .map((a) => `${a.relPath}:${a.xPct},${a.yPx},${a.wPct ?? ''},${a.noteBelow?.length ?? 0}`)
        .join('|'),
    [audios],
  );

  useEffect(() => {
    reportFreeObstacles();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(reportFreeObstacles);
    for (const el of freeItemElsRef.current.values()) {
      ro.observe(el);
    }
    return () => ro.disconnect();
  }, [expandedMap, freeVoiceSig, liveLeftPctMap, liveWidthMap, reportFreeObstacles, toolsOpenMap]);

  /** 按住语音条直接拎起实体贴纸：保留精准抓握点 + 速度惯性微倾 + 原位实时文字绕排。 */
  const handleVoiceDragPointerDown = useCallback(
    (item: NoteAudioItem, e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0 || readOnly || !onUpdateAudio) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('button, .hmn-voice-strip__wave, .hmn-voice-resize')) return;
      e.stopPropagation();

      const itemEl = (e.currentTarget as HTMLElement).closest<HTMLElement>('.hmn-voice-item');
      const stageEl = itemEl?.closest<HTMLElement>(
        '.hmn-canvas-stage, .hmn-editor-body-wrap, .hmn-mgr-card__md-wrap',
      );
      const scrollHost = itemEl?.closest<HTMLElement>(
        '.hmn-editor-body-wrap, .hmn-mgr-card__md-wrap',
      );
      if (!itemEl || !stageEl) return;

      const startX = e.clientX;
      const startY = e.clientY;
      const itemRect = itemEl.getBoundingClientRect();
      const stageW = Math.max(180, Math.round(stageEl.clientWidth));
      const startW = Math.max(128, Math.round(itemRect.width));
      const startH = Math.max(34, Math.round(itemRect.height));
      const rawGrabX = e.clientX - itemRect.left;
      const rawGrabY = e.clientY - itemRect.top;
      const wasFree = item.xPct !== undefined && item.yPx !== undefined;
      const shrinkFromFull = !wasFree && item.wPct === undefined && startW > stageW * 0.76;
      const minWPct = Math.min(100, Math.ceil((128 / stageW) * 100));
      const targetWPct = shrinkFromFull
        ? Math.max(minWPct, 48)
        : Math.round(
            Math.max(
              minWPct,
              Math.min(100, liveWidthMap[item.relPath] ?? item.wPct ?? (startW / stageW) * 100),
            ),
          );
      const liveW = Math.max(
        128,
        shrinkFromFull ? Math.round(stageW * (targetWPct / 100)) : Math.min(stageW, startW),
      );
      const grabOffsetX = Math.max(
        14,
        Math.min(liveW - 14, shrinkFromFull ? (rawGrabX / startW) * liveW : rawGrabX),
      );
      const grabOffsetY = Math.max(12, Math.min(startH - 10, rawGrabY));

      let dragging = false;
      let finalDrop: { xPct: number; yPx: number; wPct: number } | null = null;
      let prevClientX = startX;
      let tiltDeg = 0;
      let tiltDecayTimer: number | null = null;
      let obRafId: number | null = null;
      let dragRafId: number | null = null;
      let pendingDrag: VoiceLiveDrag | null = null;

      const scheduleObstacleReport = () => {
        if (obRafId !== null) return;
        obRafId = window.requestAnimationFrame(() => {
          obRafId = null;
          reportFreeObstacles();
        });
      };

      const scheduleDragVisual = (next: VoiceLiveDrag) => {
        pendingDrag = next;
        if (dragRafId !== null) return;
        dragRafId = window.requestAnimationFrame(() => {
          dragRafId = null;
          if (pendingDrag) {
            setLiveDrag(pendingDrag);
            pendingDrag = null;
          }
        });
      };

      const onMove = (ev: PointerEvent) => {
        if (!dragging) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
          dragging = true;
          document.body.style.cursor = 'grabbing';
          onDragActiveChange?.(true);
        }
        ev.preventDefault();

        if (scrollHost) {
          const hostRect = scrollHost.getBoundingClientRect();
          if (ev.clientY > hostRect.bottom - 26) {
            scrollHost.scrollTop += 7;
          } else if (ev.clientY < hostRect.top + 24 && scrollHost.scrollTop > 0) {
            scrollHost.scrollTop = Math.max(0, scrollHost.scrollTop - 7);
          }
        }

        const vx = ev.clientX - prevClientX;
        prevClientX = ev.clientX;
        tiltDeg = Math.max(-4.2, Math.min(4.2, tiltDeg * 0.6 + vx * 0.24));

        const sr = stageEl.getBoundingClientRect();
        const curStageW = Math.max(180, Math.round(stageEl.clientWidth));
        const maxLeft = Math.max(0, curStageW - liveW);
        let leftPx = Math.round(Math.max(0, Math.min(maxLeft, ev.clientX - sr.left - grabOffsetX)));
        let topPx = Math.round(Math.max(0, Math.min(2400, ev.clientY - sr.top - grabOffsetY)));
        if (leftPx <= 5) leftPx = 0;
        else if (maxLeft - leftPx <= 5) leftPx = maxLeft;
        if (topPx <= 4) topPx = 0;

        const xPct = Math.round(Math.max(0, Math.min(86, (leftPx / curStageW) * 100)));
        const curH = Math.max(34, itemEl.offsetHeight || startH);
        finalDrop = { xPct, yPx: topPx, wPct: targetWPct };

        scheduleDragVisual({
          relPath: item.relPath,
          leftPx,
          topPx,
          widthPx: liveW,
          widthPct: targetWPct,
          tiltDeg: Number(tiltDeg.toFixed(2)),
        });
        liveOverrideObRef.current = {
          relPath: item.relPath,
          box: {
            id: `voice:${item.relPath}`,
            left: leftPx,
            top: topPx,
            width: liveW,
            height: curH,
            gapX: 10,
            gapY: 6,
          },
        };
        scheduleObstacleReport();

        if (tiltDecayTimer !== null) window.clearTimeout(tiltDecayTimer);
        tiltDecayTimer = window.setTimeout(() => {
          tiltDecayTimer = null;
          tiltDeg = -0.5;
          setLiveDrag((cur) => (cur && cur.relPath === item.relPath ? { ...cur, tiltDeg: -0.5 } : cur));
        }, 85);
      };

      const finish = (cancelled: boolean) => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        if (tiltDecayTimer !== null) window.clearTimeout(tiltDecayTimer);
        if (obRafId !== null) window.cancelAnimationFrame(obRafId);
        if (dragRafId !== null) window.cancelAnimationFrame(dragRafId);
        pendingDrag = null;
        document.body.style.cursor = '';
        liveOverrideObRef.current = null;
        onLiveWrapPreview?.(null);
        setLiveDrag(null);
        if (!dragging) return;
        window.setTimeout(() => onDragActiveChange?.(false), 90);
        if (cancelled || !finalDrop) {
          reportFreeObstacles();
          return;
        }
        onUpdateAudio(item.relPath, {
          xPct: finalDrop.xPct,
          yPx: finalDrop.yPx,
          wPct: finalDrop.wPct < 99 ? finalDrop.wPct : undefined,
        });
        window.requestAnimationFrame(() => reportFreeObstacles());
        setJustLandedPath(item.relPath);
        if (landTimerRef.current !== null) window.clearTimeout(landTimerRef.current);
        landTimerRef.current = window.setTimeout(() => {
          landTimerRef.current = null;
          setJustLandedPath(null);
        }, 250);
      };

      const onUp = () => finish(false);
      const onCancel = () => finish(true);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    },
    [liveWidthMap, onDragActiveChange, onLiveWrapPreview, onUpdateAudio, readOnly, reportFreeObstacles],
  );

  /** 原位侧缘缩放手柄：实时在「紧凑小胶囊 (28%) ↔ 完整声波条 (100%)」间丝滑变形，同时驱动真实文字绕排。 */
  const handleVoiceResizePointerDown = useCallback(
    (item: NoteAudioItem, e: React.PointerEvent<HTMLSpanElement>) => {
      if (e.button !== 0 || readOnly || !onUpdateAudio) return;
      e.preventDefault();
      e.stopPropagation();

      const itemEl = (e.currentTarget as HTMLElement).closest<HTMLElement>('.hmn-voice-item');
      const stageEl = itemEl?.closest<HTMLElement>(
        '.hmn-canvas-stage, .hmn-editor-body-wrap, .hmn-mgr-card__md-wrap',
      );
      if (!itemEl || !stageEl) return;

      const stageW = Math.max(180, stageEl.clientWidth);
      const isFree = item.xPct !== undefined && item.yPx !== undefined;
      const curX = item.xPct ?? 0;
      const flipLeft = isFree && curX > 46;
      const startW = liveWidthMap[item.relPath] ?? item.wPct ?? (isFree ? 46 : 100);
      const startX = e.clientX;
      let curW = startW;
      let curXPct = curX;
      let obRafId: number | null = null;
      let resizeRafId: number | null = null;
      let pendingW: number | null = null;
      let pendingX: number | null = null;
      setResizingPath(item.relPath);
      onDragActiveChange?.(true);

      const onMove = (ev: PointerEvent) => {
        ev.preventDefault();
        const dx = ev.clientX - startX;
        const deltaPct = ((flipLeft ? -dx : dx) / stageW) * 100;
        const minWPct = Math.min(100, Math.ceil((128 / stageW) * 100));
        const maxW = isFree ? (flipLeft ? Math.min(100, curX + startW) : 100 - curX) : 100;
        curW = Math.round(Math.max(minWPct, Math.min(Math.max(minWPct, maxW), startW + deltaPct)));
        pendingW = curW;
        if (flipLeft) {
          curXPct = Math.round(Math.max(0, Math.min(86, curX + startW - curW)));
          pendingX = curXPct;
        }
        if (resizeRafId === null) {
          resizeRafId = window.requestAnimationFrame(() => {
            resizeRafId = null;
            if (pendingW !== null) {
              const w = pendingW;
              setLiveWidthMap((prev) => (prev[item.relPath] === w ? prev : { ...prev, [item.relPath]: w }));
              pendingW = null;
            }
            if (pendingX !== null) {
              const x = pendingX;
              setLiveLeftPctMap((prev) => (prev[item.relPath] === x ? prev : { ...prev, [item.relPath]: x }));
              pendingX = null;
            }
          });
        }

        if (isFree && item.yPx !== undefined) {
          const leftPx = Math.round((curXPct / 100) * stageW);
          const widthPx = Math.round((curW / 100) * stageW);
          const itemH = Math.max(34, itemEl.offsetHeight);
          liveOverrideObRef.current = {
            relPath: item.relPath,
            box: {
              id: `voice:${item.relPath}`,
              left: leftPx,
              top: item.yPx,
              width: widthPx,
              height: itemH,
              gapX: 10,
              gapY: 6,
            },
          };
          if (obRafId === null) {
            obRafId = window.requestAnimationFrame(() => {
              obRafId = null;
              reportFreeObstacles();
            });
          }
        }
      };

      const finish = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        if (obRafId !== null) window.cancelAnimationFrame(obRafId);
        if (resizeRafId !== null) window.cancelAnimationFrame(resizeRafId);
        pendingW = null;
        pendingX = null;
        liveOverrideObRef.current = null;
        setResizingPath(null);
        onLiveWrapPreview?.(null);
        setLiveWidthMap((prev) => {
          const next = { ...prev };
          delete next[item.relPath];
          return next;
        });
        setLiveLeftPctMap((prev) => {
          const next = { ...prev };
          delete next[item.relPath];
          return next;
        });
        onUpdateAudio(item.relPath, {
          wPct: curW < 98 ? curW : undefined,
          ...(isFree && flipLeft ? { xPct: curXPct } : {}),
        });
        window.setTimeout(() => onDragActiveChange?.(false), 80);
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    },
    [liveWidthMap, onDragActiveChange, onLiveWrapPreview, onUpdateAudio, readOnly, reportFreeObstacles],
  );

  if (audios.length === 0) return null;

  const renderVoiceEntry = (
    { item, reminder }: (typeof itemsWithHints)[number],
    isFree: boolean,
  ) => {
    const isPlaying = playingPath === item.relPath;
    const isTranscribing = Boolean(transcribingPaths?.has(item.relPath));
    const isPolishing = polishingPath === item.relPath;
    const playErr = playErrors[item.relPath];
    const polishErr = polishErrors[item.relPath];
    const transcribeErr = transcribeErrors?.[item.relPath];
    const activeErr: { kind: 'play' | 'polish' | 'transcribe'; message: string } | null =
      playErr
        ? { kind: 'play', message: playErr }
        : polishErr
          ? { kind: 'polish', message: polishErr }
          : transcribeErr
            ? { kind: 'transcribe', message: transcribeErr }
            : null;
    const hasTranscript = item.transcript.trim().length > 0;
    const isEditing = editingPath === item.relPath;
    const isExpanded = Boolean(expandedMap[item.relPath]) || isTranscribing || isEditing;
    const toolsOpen = Boolean(toolsOpenMap[item.relPath]);
    const progress =
      isPlaying && item.durationSec > 0 ? Math.max(0, Math.min(1, playTime / item.durationSec)) : 1;
    const showAttachedBelow =
      (typeof item.noteBelow === 'string' && item.noteBelow.length > 0) ||
      focusedAttachedPath === item.relPath;

    const activeLift = liveDrag && liveDrag.relPath === item.relPath ? liveDrag : null;
    const isResizingThis = resizingPath === item.relPath;
    const isLandedThis = justLandedPath === item.relPath;
    const effW = activeLift
      ? activeLift.widthPct
      : liveWidthMap[item.relPath] ?? item.wPct ?? (isFree ? 48 : 100);
    const effX = liveLeftPctMap[item.relPath] ?? item.xPct ?? 0;
    const isCompact = effW <= 56;
    const flipResizeLeft = isFree && effX > 46;

    const itemStyle: React.CSSProperties | undefined = activeLift
      ? {
          position: 'absolute',
          left: `${activeLift.leftPx}px`,
          top: `${activeLift.topPx}px`,
          width: `${activeLift.widthPx}px`,
          transform: `rotate(${activeLift.tiltDeg}deg) scale(1.032)`,
        }
      : isFree
        ? {
            left: `${effX}%`,
            top: `${item.yPx}px`,
            width: `${effW}%`,
          }
        : effW < 99
          ? { width: `${effW}%` }
          : undefined;

    return (
      <div
        key={item.relPath}
        ref={
          isFree
            ? (node) => {
                if (node) freeItemElsRef.current.set(item.relPath, node);
                else freeItemElsRef.current.delete(item.relPath);
              }
            : (node) => {
                if (!node) freeItemElsRef.current.delete(item.relPath);
              }
        }
        className={`hmn-voice-item${isFree ? ' is-free-canvas' : ' is-flow-item'}${
          isCompact ? ' is-compact' : ''
        }${flipResizeLeft ? ' is-resize-left' : ''}${activeLift ? ' is-sticker-lifted' : ''}${
          isResizingThis ? ' is-resizing' : ''
        }${isLandedThis ? ' is-sticker-land' : ''}`}
        style={itemStyle}
      >
        <div
          className={`hmn-voice-strip${isPlaying ? ' is-playing' : ''}${
            isExpanded ? ' is-expanded' : ''
          }${isCompact ? ' is-compact' : ''}`}
        >
          <div
            className="hmn-voice-strip__bar"
            onPointerDown={(e) => handleVoiceDragPointerDown(item, e)}
          >
            {!readOnly && onUpdateAudio && (
              <span
                className="hmn-voice-strip__grip"
                data-tip="拖动到纸面任意位置"
                data-tip-side="top"
                aria-hidden="true"
              >
                <GripVertical size={11} strokeWidth={2} />
              </span>
            )}

            <button
              type="button"
              className="hmn-voice-strip__play"
              data-tip={isPlaying ? '暂停' : '播放'}
              data-tip-side="top"
              aria-label={isPlaying ? '暂停播放' : '播放语音'}
              onClick={() => handleTogglePlay(item)}
            >
              {isPlaying ? (
                <Pause size={11.5} fill="currentColor" strokeWidth={0} aria-hidden="true" />
              ) : (
                <Play
                  size={11.5}
                  fill="currentColor"
                  strokeWidth={0}
                  style={{ marginLeft: 1 }}
                  aria-hidden="true"
                />
              )}
            </button>

            <VoiceWaveTrack
              peaks={item.peaks}
              isPlaying={isPlaying}
              progress={progress}
              fallbackCount={isCompact ? 9 : 22}
              onPointerDown={(e) => {
                e.stopPropagation();
                handleScrub(item, e);
              }}
            />

            <OdometerTime
              seconds={isPlaying ? playTime : item.durationSec}
              className="hmn-voice-strip__time"
            />

            {isPlaying && (
              <button
                type="button"
                className="hmn-voice-strip__speed"
                data-tip="倍速"
                data-tip-side="top"
                onClick={handleCycleSpeed}
              >
                {speed === 1 ? '1×' : '1.5×'}
              </button>
            )}

            {isTranscribing ? (
              <span className="hmn-voice-strip__status">
                <span className="hmn-voice-strip__full-only">转录中…</span>
                <span className="hmn-voice-strip__compact-only">…</span>
              </span>
            ) : hasTranscript ? (
              <button
                type="button"
                className={`hmn-voice-strip__toggle${isExpanded ? ' is-open' : ''}`}
                data-tip={isExpanded ? '收起文字' : '查看文字'}
                data-tip-side="top"
                aria-expanded={isExpanded}
                onClick={() => {
                  const nextOpen = !isExpanded;
                  setExpandedMap((prev) => ({ ...prev, [item.relPath]: nextOpen }));
                  if (!nextOpen) {
                    setToolsOpenMap((prev) => ({ ...prev, [item.relPath]: false }));
                    if (activeErr) dismissError(activeErr.kind, item.relPath, hasTranscript);
                  }
                }}
              >
                <span className="hmn-voice-strip__full-only">
                  <span>文字</span>
                  <ChevronDown size={11} strokeWidth={2.2} aria-hidden="true" />
                </span>
                <span className="hmn-voice-strip__compact-only">
                  <FileText size={11.5} strokeWidth={2.1} aria-hidden="true" />
                </span>
              </button>
            ) : !readOnly && onRetryTranscribe ? (
              <button
                type="button"
                className="hmn-voice-strip__toggle"
                data-tip="转为文字"
                data-tip-side="top"
                onClick={() => {
                  onDismissTranscribeError?.(item.relPath);
                  onRetryTranscribe(item.relPath);
                }}
              >
                <span className="hmn-voice-strip__full-only">转文字</span>
                <span className="hmn-voice-strip__compact-only">
                  <FileText size={11.5} strokeWidth={2.1} aria-hidden="true" />
                </span>
              </button>
            ) : null}

            {!readOnly && onDeleteAudio && (
              <button
                type="button"
                className="hmn-voice-strip__del"
                data-tip="删除"
                data-tip-side="top"
                aria-label="删除语音"
                onClick={() => {
                  if (playingPath === item.relPath && audioElRef.current) {
                    audioElRef.current.pause();
                    setPlayingPath(null);
                  }
                  onDeleteAudio(item.relPath);
                }}
              >
                <Trash2
                  size={11.5}
                  strokeWidth={2}
                  className="hmn-voice-strip__full-only"
                  aria-hidden="true"
                />
                <X
                  size={9.5}
                  strokeWidth={2.5}
                  className="hmn-voice-strip__compact-only"
                  aria-hidden="true"
                />
              </button>
            )}
          </div>

          {/* 语音块左右缩放手柄：可缩为小胶囊或拉宽为标准声波条；双击一键切换 */}
          {!readOnly && onUpdateAudio && (
            <span
              className="hmn-voice-resize"
              data-tip={isCompact ? '拖宽或双击恢复' : '拖动调宽 · 双击缩成胶囊'}
              data-tip-side="top"
              onPointerDown={(e) => handleVoiceResizePointerDown(item, e)}
              onDoubleClick={(e) => {
                e.stopPropagation();
                onUpdateAudio(item.relPath, { wPct: isCompact ? undefined : 46 });
              }}
            />
          )}

          {/* 方案 B 语音附注折叠抽屉：仅展示纯净转录文案，下方工具栏默认收起由单钮展开 */}
          <div className={`hmn-voice-drawer${isExpanded ? ' is-open' : ''}`}>
            <div className="hmn-voice-drawer__inner">
              {isTranscribing ? (
                <p className="hmn-voice-transcript is-loading">转录中…</p>
              ) : isEditing ? (
                <textarea
                  className="hmn-voice-transcript-edit"
                  value={editingDraft}
                  rows={Math.max(2, Math.min(5, editingDraft.split('\n').length + 1))}
                  autoFocus
                  onChange={(e) => setEditingDraft(e.target.value)}
                  onBlur={() => commitEditTranscript(item.relPath, item.transcript)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      setEditingPath(null);
                    } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      commitEditTranscript(item.relPath, item.transcript);
                    }
                  }}
                />
              ) : (
                <>
                  {hasTranscript && (
                    <>
                      <div className="hmn-voice-transcript-row">
                        <p
                          className="hmn-voice-transcript"
                          data-tip={!readOnly ? '双击编辑' : undefined}
                          data-tip-side="top"
                          onDoubleClick={() => {
                            if (!readOnly && onUpdateAudio) beginEditTranscript(item);
                          }}
                        >
                          {item.transcript}
                          {item.polished && (
                            <span className="hmn-voice-polished-tag">已润色</span>
                          )}
                        </p>
                        {!readOnly && (
                          <button
                            type="button"
                            className={`hmn-voice-tools-btn${toolsOpen ? ' is-open' : ''}`}
                            data-tip={toolsOpen ? '收起工具' : '展开工具'}
                            data-tip-side="top"
                            aria-label={toolsOpen ? '收起工具栏' : '展开工具栏'}
                            aria-expanded={toolsOpen}
                            onClick={() =>
                              setToolsOpenMap((prev) => ({
                                ...prev,
                                [item.relPath]: !prev[item.relPath],
                              }))
                            }
                          >
                            <MoreHorizontal size={13.5} strokeWidth={2.1} aria-hidden="true" />
                          </button>
                        )}
                      </div>

                      {!readOnly && (
                        <div className={`hmn-voice-tools-drawer${toolsOpen ? ' is-open' : ''}`}>
                          <div className="hmn-voice-tools-drawer__inner">
                            <div className="hmn-voice-actions">
                              {(onUpdateAudio || onInsertText) && (
                                <button
                                  type="button"
                                  className="hmn-voice-act is-primary"
                                  onClick={() => {
                                    appendToVoiceBelow(item, item.transcript, onInsertText, true);
                                    flashFeedback(`insert:${item.relPath}`);
                                  }}
                                >
                                  {feedbackKey === `insert:${item.relPath}` ? (
                                    <>
                                      <Check size={11} strokeWidth={2.3} />
                                      <span>已写入</span>
                                    </>
                                  ) : (
                                    <>
                                      <CornerDownLeft size={11} strokeWidth={2.1} />
                                      <span>写入正文</span>
                                    </>
                                  )}
                                </button>
                              )}

                              <button
                                type="button"
                                className="hmn-voice-act"
                                disabled={isPolishing}
                                onClick={() => void handlePolish(item)}
                              >
                                <Sparkles size={11} strokeWidth={2} />
                                <span>
                                  {isPolishing
                                    ? '润色中…'
                                    : feedbackKey === `polish:${item.relPath}`
                                      ? '已润色'
                                      : '润色'}
                                </span>
                              </button>

                              {rawBackupMap[item.relPath] && (
                                <button
                                  type="button"
                                  className="hmn-voice-act"
                                  onClick={() => handleRevertPolish(item)}
                                >
                                  <RotateCcw size={10.5} strokeWidth={2} />
                                  <span>原话</span>
                                </button>
                              )}

                              {onUpdateAudio && (
                                <button
                                  type="button"
                                  className="hmn-voice-act"
                                  onClick={() => beginEditTranscript(item)}
                                >
                                  <Pencil size={10.5} strokeWidth={2} />
                                  <span>微调</span>
                                </button>
                              )}

                              {(onUpdateAudio || onInsertTodo) && (
                                <button
                                  type="button"
                                  className="hmn-voice-act"
                                  onClick={() => {
                                    const todo = transcriptToTodoLines(item.transcript);
                                    if (todo) {
                                      appendToVoiceBelow(item, todo, onInsertTodo, true);
                                      flashFeedback(`todo:${item.relPath}`);
                                    }
                                  }}
                                >
                                  <ListTodo size={11} strokeWidth={2} />
                                  <span>
                                    {feedbackKey === `todo:${item.relPath}` ? '已转待办' : '转待办'}
                                  </span>
                                </button>
                              )}

                              {reminder && (onUpdateAudio || onInsertReminder) && (
                                <button
                                  type="button"
                                  className="hmn-voice-act is-reminder"
                                  onClick={() => {
                                    appendToVoiceBelow(item, reminder.line, onInsertReminder, true);
                                    flashFeedback(`rem:${item.relPath}`);
                                  }}
                                >
                                  <Bell size={11} strokeWidth={2} />
                                  <span>
                                    {feedbackKey === `rem:${item.relPath}`
                                      ? '已建提醒'
                                      : reminder.label}
                                  </span>
                                </button>
                              )}

                              <button
                                type="button"
                                className="hmn-voice-act"
                                onClick={() => {
                                  void capture.writeText(item.transcript).catch(() => undefined);
                                  flashFeedback(`copy:${item.relPath}`);
                                }}
                              >
                                {feedbackKey === `copy:${item.relPath}` ? (
                                  <Check size={11} strokeWidth={2.2} />
                                ) : (
                                  <Copy size={10.5} strokeWidth={2} />
                                )}
                                <span>
                                  {feedbackKey === `copy:${item.relPath}` ? '已复制' : '复制'}
                                </span>
                              </button>

                              {onRetryTranscribe && (
                                <button
                                  type="button"
                                  className="hmn-voice-act"
                                  onClick={() => {
                                    onDismissTranscribeError?.(item.relPath);
                                    onRetryTranscribe(item.relPath);
                                  }}
                                >
                                  <span>重转</span>
                                </button>
                              )}

                              {isFree && onUpdateAudio && (
                                <button
                                  type="button"
                                  className="hmn-voice-act"
                                  onClick={() =>
                                    onUpdateAudio(item.relPath, {
                                      xPct: undefined,
                                      yPx: undefined,
                                      wPct: undefined,
                                    })
                                  }
                                >
                                  <span>归底</span>
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      )}
                    </>
                  )}

                  {activeErr && (
                    <div className="hmn-voice-transcript-err" role="alert">
                      <span className="hmn-voice-transcript-err__msg">{activeErr.message}</span>
                      <span className="hmn-voice-transcript-err__ops">
                        {!readOnly &&
                          (activeErr.kind === 'polish' ||
                            activeErr.kind === 'play' ||
                            Boolean(onRetryTranscribe)) && (
                            <button
                              type="button"
                              className="hmn-voice-act is-primary"
                              onClick={() => {
                                if (activeErr.kind === 'polish') {
                                  dismissError('polish', item.relPath, hasTranscript);
                                  void handlePolish(item);
                                } else if (activeErr.kind === 'play') {
                                  dismissError('play', item.relPath, hasTranscript);
                                  handleTogglePlay(item);
                                } else {
                                  onDismissTranscribeError?.(item.relPath);
                                  onRetryTranscribe?.(item.relPath);
                                }
                              }}
                            >
                              重试
                            </button>
                          )}
                        <button
                          type="button"
                          className="hmn-voice-act"
                          onClick={() =>
                            dismissError(activeErr.kind, item.relPath, hasTranscript)
                          }
                        >
                          返回
                        </button>
                      </span>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        {/* 附着在该条语音记录正下方的可编辑正文区（由「写入正文 / 转待办 / 提醒」生成） */}
        {showAttachedBelow && (
          <div
            className="hmn-voice-attached"
            onFocusCapture={() => setFocusedAttachedPath(item.relPath)}
            onBlurCapture={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              setFocusedAttachedPath((cur) => (cur === item.relPath ? null : cur));
              if ((item.noteBelow ?? '').trim().length === 0) {
                onUpdateAudio?.(item.relPath, { noteBelow: undefined });
              }
              onBlurAttached?.();
            }}
          >
            {previewMode || readOnly ? (
              <NoteMarkdown
                body={item.noteBelow ?? ''}
                fontFamily={fontFamily}
                fontSize={fontSize}
                fontWeight={fontWeight}
                onToggleTodo={
                  !readOnly && onUpdateAudio
                    ? (lineIdx) => {
                        const cur = item.noteBelow ?? '';
                        const next = toggleTodoLine(cur, lineIdx);
                        if (next !== cur) onUpdateAudio(item.relPath, { noteBelow: next });
                      }
                    : undefined
                }
                onDoubleClick={onDoubleClickPreview}
              />
            ) : (
              <NoteRichEditor
                value={item.noteBelow ?? ''}
                fontFamily={fontFamily}
                fontSize={fontSize}
                fontWeight={fontWeight}
                placeholder=""
                triggers={triggers}
                knownApps={knownApps}
                onRequestKnownApps={onRequestKnownApps}
                onTriggerAction={onTriggerAction}
                onPasteImages={onPasteImages}
                onChange={(nextText) =>
                  onUpdateAudio?.(item.relPath, {
                    noteBelow: nextText.length > 0 ? nextText : undefined,
                  })
                }
                onBlur={onBlurAttached}
              />
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      {itemsWithHints.map((entry) =>
        renderVoiceEntry(entry, entry.item.xPct !== undefined && entry.item.yPx !== undefined),
      )}
    </>
  );
}
