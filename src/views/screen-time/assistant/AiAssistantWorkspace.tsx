// 「屏幕时间 · AI 助手」独立对话工作区（基于本机屏幕记忆 RAG 检索与多轮流式问答）。
// 版权说明：会话栏 + 空态首页 + 范围标签 + 关联动态上下文 + 证据溯源交互设计参考 ScreenMemoDesktop (AGPL-3.0-only)。

import '../styles/ai-shell.css';
import '../styles/ai-chat.css';
import '../styles/ai-composer.css';
import '../styles/ai-panels.css';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AlertCircle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  BookOpen,
  CalendarCheck,
  Check,
  Clock,
  Copy,
  FileText,
  FolderOpen,
  History,
  Image as ImageIcon,
  PanelLeft,
  PanelLeftClose,
  Pencil,
  RotateCw,
  Search,
  Settings2,
  Slash,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquarePen,
  StickyNote,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { clipboard, notes, screenRecord, system } from '@/lib/ipc';
import { srThumbUrl } from '@/lib/platform';
import { useSettings } from '@/lib/settings';
import type {
  ManualBackfillDraft,
  ScreenStage,
  SrAiEvidence,
  SrAiMessage,
  SrAiSegmentRef,
  SrFrameItem,
} from '@/lib/types';
import { Button, Select } from '@/ui/controls';
import { MemoryRecallStage, type MemoryRecallItem } from '@/ui/MemoryRecallStage';
import { formatRecallDateLabel } from '@/ui/memoryRecallModel';
import { notify } from '@/ui/overlays';
import { ThoughtMatrix, type ThoughtStep } from '@/ui/ThoughtMatrix';

import { formatManualCategoryLabel, looksLikeBackfillIntent } from '../aiOcrModel';
import { fmtHm } from '../moments/dynamicsModel';
import { ScreenTimeSegmented } from '../ScreenTimeSegmented';
import { useScreenTime } from '../useScreenTimeState';

import { AssistantStreamMarkdown } from './AssistantStreamMarkdown';
import {
  type AssistantThinkingStage,
  buildFollowUpSuggestions,
  buildThinkingStatusLine,
  formatFrameDateStamp,
  formatRelativeConvTime,
  mergeCommittedReply,
} from './assistantViewModel';
import { FramePickerPopover } from './FramePickerPopover';

type ScopeKind = 'day' | 'week' | 'all';

interface AiAssistantWorkspaceProps {
  onOpenLightbox?: (frames: SrFrameItem[], index: number) => void;
  onJumpSegment?: (seg: SrAiSegmentRef) => void;
  onOpenAiSettings?: () => void;
  onOpenImageSearch?: () => void;
}

/** 统一视觉语言的证据托盘：流式召回期播放 5 拍 MemoryRecallStage，落库后无缝承接同比例 16:10 紧凑画廊，杜绝跳变。 */
function EvidenceTray({
  evidence,
  isZh,
  animateRecall = false,
  runKey,
  onOpenLightbox,
  onJumpSegment,
}: {
  evidence: SrAiEvidence;
  isZh: boolean;
  animateRecall?: boolean;
  runKey?: string;
  onOpenLightbox?: (frames: SrFrameItem[], index: number) => void;
  onJumpSegment?: (seg: SrAiSegmentRef) => void;
}) {
  if (evidence.segments.length === 0 && evidence.frames.length === 0) return null;
  const nowMs = Date.now();
  const useStage = animateRecall && evidence.frames.length > 0;
  const stageItems: MemoryRecallItem[] = useStage
    ? evidence.frames.map((f) => ({
        id: String(f.id),
        thumbUrl: srThumbUrl(f.id, f.fileRev, f.relPath),
        title: f.appName,
        subtitle: f.subwindowName || f.domain || undefined,
        timeLabel: fmtHm(f.tsMs),
        dateLabel: formatRecallDateLabel(f.tsMs, nowMs, isZh),
        matchClue: f.subwindowName || (f.ocrText ? f.ocrText.replace(/\s+/g, ' ').trim().slice(0, 28) : undefined),
        starred: Boolean(f.starred),
      }))
    : [];
  const stageAmbient: MemoryRecallItem[] = useStage
    ? (evidence.ambientFrames ?? []).map((f) => ({
        id: String(f.id),
        thumbUrl: srThumbUrl(f.id, f.fileRev, f.relPath),
        title: f.appName,
        timeLabel: fmtHm(f.tsMs),
        dateLabel: formatRecallDateLabel(f.tsMs, nowMs, isZh),
      }))
    : [];

  const galleryFrames = evidence.frames.slice(0, 4);
  const extraCount = Math.max(0, evidence.frames.length - galleryFrames.length);

  return (
    <div className="st-ai-evidence">
      {useStage ? (
        <MemoryRecallStage
          runKey={runKey ?? `ai-ev-${evidence.frames[0]?.id ?? 0}`}
          loading={false}
          items={stageItems}
          ambientItems={stageAmbient}
          totalMatchedCount={evidence.frames.length}
          totalCorpusCount={evidence.totalFrames}
          size="sm"
          surface="auto"
          maxHero={4}
          sensitive
          onSelectItem={(_, idx) => onOpenLightbox?.(evidence.frames, idx)}
        />
      ) : (
        galleryFrames.length > 0 && (
          <div className="st-ai-ev-strip">
            <div className="st-ai-ev-strip__head">
              <span className="st-ai-ev-label">
                <ImageIcon size={11} />
                <span>
                  {isZh
                    ? `参考画面 · ${evidence.frames.length} 帧`
                    : `Referenced captures · ${evidence.frames.length}`}
                </span>
              </span>
              {extraCount > 0 && (
                <button
                  type="button"
                  className="st-dy-link-btn"
                  onClick={() => onOpenLightbox?.(evidence.frames, 0)}
                >
                  {isZh ? `查看全部 +${extraCount}` : `View all +${extraCount}`}
                </button>
              )}
            </div>
            <div
              className="st-ai-ev-gallery"
              data-count={galleryFrames.length}
            >
              {galleryFrames.map((f, idx) => {
                const clue =
                  f.subwindowName ||
                  (f.ocrText ? f.ocrText.replace(/\s+/g, ' ').trim().slice(0, 32) : '');
                return (
                  <button
                    key={f.id}
                    type="button"
                    className="st-ai-ev-card"
                    title={`${f.appName} · ${formatFrameDateStamp(f.tsMs, nowMs, isZh)}${clue ? ` — ${clue}` : ''}`}
                    onClick={() => onOpenLightbox?.(evidence.frames, idx)}
                  >
                    <span className="st-ai-ev-card__media">
                      <img
                        src={srThumbUrl(f.id, f.fileRev, f.relPath)}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        className="st-sensitive"
                      />
                      <span className="st-ai-ev-card__cap">
                        <span className="st-ai-ev-card__top">
                          <strong className="st-sensitive">{f.appName}</strong>
                          <span className="cn-numeric">{formatFrameDateStamp(f.tsMs, nowMs, isZh)}</span>
                        </span>
                        {clue && <span className="st-ai-ev-card__clue st-sensitive">{clue}</span>}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )
      )}

      {evidence.segments.length > 0 && (
        <div className="st-ai-ev-segs">
          <span className="st-ai-ev-label">{isZh ? '引用动态' : 'Moments'}</span>
          {evidence.segments.map((seg) => (
            <button
              key={seg.id}
              type="button"
              className="st-ai-ev-chip"
              onClick={() => onJumpSegment?.(seg)}
            >
              <Clock size={11} />
              <span className="cn-numeric">{fmtHm(seg.startMs)}</span>
              <span className="cn-truncate st-sensitive">{seg.title}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function buildMemoryThoughtSteps(evidence: SrAiEvidence, isZh: boolean): ThoughtStep[] {
  const steps: ThoughtStep[] = [];
  if (evidence.segments.length > 0) {
    steps.push({
      id: 'ev-segs',
      title: isZh
        ? `检索 ${evidence.segments.length} 段活动动态`
        : `Checked ${evidence.segments.length} activity segments`,
      detail: evidence.segments
        .slice(0, 2)
        .map((s) => s.title)
        .filter(Boolean)
        .join(' · '),
      weight: 42 + evidence.segments.length * 10,
    });
  }
  if (evidence.frames.length > 0) {
    const appNames = Array.from(new Set(evidence.frames.map((f) => f.appName))).slice(0, 3);
    steps.push({
      id: 'ev-frames',
      title: isZh
        ? `核对 ${evidence.frames.length} 帧关联画面`
        : `Inspected ${evidence.frames.length} matching frames`,
      detail: appNames.join(' · '),
      weight: 38 + evidence.frames.length * 6,
    });
  }
  return steps;
}

/** 判断助手流式事件是否仍属于当前活跃会话与当前发送代次，阻断切换会话后的迟到事件写脏状态（P2-13）。 */
export function shouldApplyAssistantStreamEvent(
  eventSeq: number,
  currentSeq: number,
  targetConvId: string,
  activeConvId: string | null,
): boolean {
  return eventSeq === currentSeq && activeConvId === targetConvId;
}

/** 助手会话发送/切换/删除代次协调器（生产与单测共用，统一管理删除中锁定、流归属、灯箱/动态新提问失效与 await 复核，B7 / P2-13）。 */
export function createAssistantSendCoordinator() {
  let streamSeq = 0;
  let preparingSend = false;
  let activeConvId: string | null = null;
  let streamingConvId: string | null = null;
  const deletingConvIds = new Set<string>();

  return {
    getActiveConvId(): string | null {
      return activeConvId;
    },
    getStreamingConvId(): string | null {
      return streamingConvId;
    },
    setActiveConvId(id: string | null): void {
      activeConvId = id;
    },
    isPreparingSend(): boolean {
      return preparingSend;
    },
    isDeleting(id: string | null): boolean {
      return id !== null && deletingConvIds.has(id);
    },
    canBeginSend(targetConvId: string | null = activeConvId): boolean {
      return !preparingSend && streamingConvId === null && !this.isDeleting(targetConvId);
    },
    beginSend(): { token: number; targetConvId: string | null } | null {
      if (!this.canBeginSend(activeConvId)) return null;
      preparingSend = true;
      streamSeq += 1;
      return { token: streamSeq, targetConvId: activeConvId };
    },
    finishPrepare(token: number, convId: string): boolean {
      if (token !== streamSeq || deletingConvIds.has(convId)) return false;
      activeConvId = convId;
      preparingSend = false;
      streamingConvId = convId;
      return true;
    },
    abortPrepare(token: number): boolean {
      if (token !== streamSeq) return false;
      preparingSend = false;
      return true;
    },
    finishStream(token: number, convId: string): boolean {
      if (token === streamSeq && streamingConvId === convId) {
        streamingConvId = null;
        return true;
      }
      return false;
    },
    /** 统一处理新对话、切换会话、灯箱/动态新提问与卸载清理：递增代次并取消当前流。 */
    switchContext(nextConvId: string | null): { cancelConvId: string | null } {
      const cancelConvId = streamingConvId;
      streamSeq += 1;
      preparingSend = false;
      streamingConvId = null;
      activeConvId = nextConvId;
      return { cancelConvId };
    },
    stopActiveStream(): { cancelConvId: string | null } {
      const cancelConvId = streamingConvId;
      streamSeq += 1;
      preparingSend = false;
      streamingConvId = null;
      return { cancelConvId };
    },
    /** 删除 IPC 发起前即登记删除中集合，阻断该会话新发送并取消其活跃流。 */
    beginDelete(id: string): { cancelConvId: string | null } {
      deletingConvIds.add(id);
      const cancelConvId = streamingConvId === id ? id : null;
      if (cancelConvId !== null || (preparingSend && activeConvId === id)) {
        streamSeq += 1;
        preparingSend = false;
        if (streamingConvId === id) {
          streamingConvId = null;
        }
      }
      return { cancelConvId };
    },
    /** 删除 IPC 成功后按最新活跃会话与流归属清理，绝不误伤期间切走的新会话 B。 */
    completeDelete(id: string): { clearedActive: boolean; cancelConvId: string | null } {
      deletingConvIds.delete(id);
      const clearedActive = activeConvId === id;
      const cancelConvId = streamingConvId === id ? id : null;
      if (clearedActive) {
        activeConvId = null;
      }
      if (cancelConvId !== null) {
        streamingConvId = null;
      }
      if (clearedActive || cancelConvId !== null) {
        streamSeq += 1;
        preparingSend = false;
      }
      return { clearedActive, cancelConvId };
    },
    failDelete(id: string): void {
      deletingConvIds.delete(id);
    },
    isTokenCurrent(token: number): boolean {
      return token === streamSeq;
    },
    shouldApplyEvent(token: number, targetConvId: string): boolean {
      return (
        !deletingConvIds.has(targetConvId) &&
        shouldApplyAssistantStreamEvent(token, streamSeq, targetConvId, activeConvId)
      );
    },
  };
}

interface StreamingTurn {
  convId: string;
  clientKey: string;
  model: string;
  text: string;
  reasoning: string;
  evidence: SrAiEvidence;
  stage: AssistantThinkingStage;
  startedAt: number;
  thoughtMs: number | null;
  promptForRetry: string;
  attachedFrame: SrFrameItem | null;
  attachedSegment: SrAiSegmentRef | null;
}

interface StoppedTurn {
  convId: string;
  clientKey: string;
  model: string;
  text: string;
  reasoning: string;
  evidence: SrAiEvidence;
  thoughtMs: number | null;
  promptForRetry: string;
}

interface InlineErrorState {
  convId: string;
  message: string;
  prompt: string;
  attachedFrame: SrFrameItem | null;
  attachedSegment: SrAiSegmentRef | null;
}

export function AiAssistantWorkspace({
  onOpenLightbox,
  onJumpSegment,
  onOpenAiSettings,
  onOpenImageSearch,
}: AiAssistantWorkspaceProps) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();
  const settings = useSettings();

  const [railOpen, setRailOpen] = useState(false);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [scopeKind, setScopeKind] = useState<ScopeKind>('day');
  const [input, setInput] = useState('');
  const [attachedSegment, setAttachedSegment] = useState<SrAiSegmentRef | null>(null);
  const [attachedFrame, setAttachedFrame] = useState<SrFrameItem | null>(null);
  const [homeMode, setHomeMode] = useState<'inside' | 'agent'>('inside');
  const [activePop, setActivePop] = useState<'skills' | 'frames' | null>(null);
  const controlsWrapRef = useRef<HTMLDivElement>(null);

  const [renamingConvId, setRenamingConvId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [copiedMsgId, setCopiedMsgId] = useState<number | string | null>(null);
  const [showScrollBtn, setShowScrollBtn] = useState(false);

  const [backfillCard, setBackfillCard] = useState<{
    prompt: string;
    dayKey: string;
    entries: ManualBackfillDraft[];
    parserMode: string;
    warning: string | null;
    saving: boolean;
    savedIds: number[] | null;
  } | null>(null);
  const [backfillParsing, setBackfillParsing] = useState(false);
  const [streaming, setStreaming] = useState<StreamingTurn | null>(null);
  const [stoppedTurn, setStoppedTurn] = useState<StoppedTurn | null>(null);
  const [inlineError, setInlineError] = useState<InlineErrorState | null>(null);

  const threadRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const sendCoordRef = useRef(createAssistantSendCoordinator());
  // 保持流式消息 → 落库消息使用同一 React key，零卸载闪跳，延续 ThoughtMatrix 凝结与 StreamText 末词淡入
  const stableKeyByMsgIdRef = useRef<Map<number, string>>(new Map());
  const committedThoughtMsRef = useRef<Map<string, number>>(new Map());
  const [msgThoughtMs, setMsgThoughtMs] = useState<Record<number, number>>({});

  const switchConversationContext = useCallback((nextConvId: string | null) => {
    const { cancelConvId } = sendCoordRef.current.switchContext(nextConvId);
    if (cancelConvId) {
      void screenRecord.aiCancel(cancelConvId);
      setStreaming(null);
    }
    setStoppedTurn(null);
    setInlineError(null);
    setActiveConvId(nextConvId);
    stickRef.current = true;
    setShowScrollBtn(false);
  }, []);

  useEffect(
    () => () => {
      const { cancelConvId } = sendCoordRef.current.switchContext(null);
      if (cancelConvId) {
        void screenRecord.aiCancel(cancelConvId);
      }
    },
    [],
  );

  // 计算当前是否已配置对话模型
  const chatModelLabel = useMemo(() => {
    const aiCfg = settings?.ai;
    const srCfg = settings?.screenRecord;
    if (!aiCfg) return null;
    const trySpec = (spec: string | undefined) => {
      const s = spec?.trim();
      if (!s) return null;
      const slash = s.indexOf('/');
      if (slash <= 0) return null;
      const pid = s.slice(0, slash);
      const model = s.slice(slash + 1);
      const p = aiCfg.providers.find((x) => x.enabled && x.id === pid && x.models.includes(model));
      return p ? `${p.name} · ${model}` : null;
    };
    const exact = trySpec(srCfg?.chatModel) ?? trySpec(aiCfg.defaultModel);
    if (exact) return exact;
    const first = aiCfg.providers.find((x) => x.enabled && x.models.length > 0);
    return first && first.models[0] ? `${first.name} · ${first.models[0]}` : null;
  }, [settings]);

  const aiAssistantAllowed =
    Boolean(settings?.screenRecord?.allowAiAssistant) && !settings?.general?.offlineMode;
  const aiReady = chatModelLabel !== null && aiAssistantAllowed;

  const { data: conversations = [] } = useQuery({
    queryKey: ['sr-ai-convs'],
    queryFn: () => screenRecord.aiConversations(),
  });

  const { data: mcpStatus } = useQuery({
    queryKey: ['mcp-status'],
    queryFn: () => system.mcpStatus(),
  });

  // 点击外部或按 Esc 轻关闭「快捷指令 / 附带画面」浮层
  useEffect(() => {
    if (!activePop) return;
    const onDown = (e: MouseEvent) => {
      if (controlsWrapRef.current && !controlsWrapRef.current.contains(e.target as Node)) {
        setActivePop(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setActivePop(null);
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [activePop]);

  // 接管来自「动态」页的「问 AI」上下文跳转
  useEffect(() => {
    if (!st.pendingAskSegment) return;
    const seg = st.pendingAskSegment;
    st.setPendingAskSegment(null);
    switchConversationContext(null);
    setHomeMode('inside');
    setAttachedFrame(null);
    setAttachedSegment(seg);
    setScopeKind('day');
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [st, switchConversationContext]);

  // 接管来自灯箱 / 搜索弹窗的「✦ 问此瞬间」上下文跳转
  useEffect(() => {
    if (!st.pendingAskFrame) return;
    const f = st.pendingAskFrame;
    st.setPendingAskFrame(null);
    switchConversationContext(null);
    setHomeMode('inside');
    setAttachedSegment(null);
    setAttachedFrame(f);
    setScopeKind('day');
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [st, switchConversationContext]);

  const { data: healthSnap } = useQuery({
    queryKey: ['sr-ai-health'],
    queryFn: () => screenRecord.aiHealthSnapshot(),
    staleTime: 30_000,
  });

  const { data: messages = [] } = useQuery({
    queryKey: ['sr-ai-msgs', activeConvId],
    queryFn: () => (activeConvId ? screenRecord.aiMessages(activeConvId) : Promise.resolve([])),
    enabled: activeConvId !== null,
  });

  // 智能贴底跟随：流式期间用 rAF 柔和逼近底部，用户主动上翻看前文时立刻让出控制权
  const isStreamingLive = streaming !== null;
  useEffect(() => {
    const el = threadRef.current;
    if (!el || !stickRef.current) return;
    if (!isStreamingLive) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, isStreamingLive, stoppedTurn, inlineError]);

  useEffect(() => {
    if (!isStreamingLive) return;
    let raf = 0;
    const follow = () => {
      const el = threadRef.current;
      if (el && stickRef.current) {
        const gap = el.scrollHeight - el.clientHeight - el.scrollTop;
        if (gap > 0.5) {
          el.scrollTop += Math.max(1.5, gap * 0.24);
        }
      }
      raf = window.requestAnimationFrame(follow);
    };
    raf = window.requestAnimationFrame(follow);
    return () => window.cancelAnimationFrame(raf);
  }, [isStreamingLive]);

  const handleThreadScroll = () => {
    const el = threadRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.clientHeight - el.scrollTop;
    const nearBottom = dist <= 40;
    stickRef.current = nearBottom;
    setShowScrollBtn(!nearBottom && dist > 140);
  };

  const scrollToBottom = () => {
    const el = threadRef.current;
    if (!el) return;
    stickRef.current = true;
    setShowScrollBtn(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  useEffect(() => {
    if (streaming || !activeConvId || messages.length === 0) return;
    const pendingMs = committedThoughtMsRef.current.get(activeConvId);
    if (pendingMs === undefined) return;
    const last = messages[messages.length - 1];
    if (last && last.role === 'assistant' && last.id > 0) {
      committedThoughtMsRef.current.delete(activeConvId);
      setMsgThoughtMs((prev) => (prev[last.id] !== undefined ? prev : { ...prev, [last.id]: pendingMs }));
    }
  }, [messages, streaming, activeConvId]);

  useEffect(() => {
    if (copiedMsgId === null) return;
    const timer = window.setTimeout(() => setCopiedMsgId(null), 1400);
    return () => window.clearTimeout(timer);
  }, [copiedMsgId]);

  // 严格对称的 2×2 常用提问卡片
  const quickPrompts = useMemo(
    () =>
      isZh
        ? [
            {
              icon: CalendarCheck,
              tone: 'accent' as const,
              title: '总结今天做了什么',
              desc: '按时间梳理主要产出与耗时分布',
              prompt: '帮我按时间顺序总结今天主要做了什么，列出核心产出与耗时最多的事项。',
            },
            {
              icon: FileText,
              tone: 'good' as const,
              title: '生成站会日报',
              desc: '整理今日进展、下一步与潜在阻塞',
              prompt: '根据今天的屏幕记录，帮我写一份简洁的 Markdown 站会日报（今日亮点、完成项、进行中与阻塞）。',
            },
            {
              icon: Activity,
              tone: 'warn' as const,
              title: '分析中断原因',
              desc: '找出今天打断专注的应用与时段',
              prompt: '分析一下我今天哪些时段最容易中断，最常被什么窗口或网站打断，给 2 条具体建议。',
            },
            {
              icon: BookOpen,
              tone: 'violet' as const,
              title: '回顾刚看过的资料',
              desc: '汇总浏览过的网页、文档与关键信息',
              prompt: '帮我梳理我今天浏览或阅读过的关键文档、网页与报错要点。',
            },
          ]
        : [
            {
              icon: CalendarCheck,
              tone: 'accent' as const,
              title: 'Summarize today',
              desc: 'Chronological breakdown of key work & output',
              prompt: 'Summarize what I worked on today in chronological order, highlighting major outputs and time spent.',
            },
            {
              icon: FileText,
              tone: 'good' as const,
              title: 'Draft standup update',
              desc: 'Highlights, completed work, and blockers',
              prompt: 'Write a crisp Markdown standup update based on today’s screen memory (Highlights, Completed, Next, Blockers).',
            },
            {
              icon: Activity,
              tone: 'warn' as const,
              title: 'Diagnose distractions',
              desc: 'Find what pulled you out of deep focus',
              prompt: 'Analyze when I got distracted today and which apps or sites broke my focus most often.',
            },
            {
              icon: BookOpen,
              tone: 'violet' as const,
              title: 'Recap what I read',
              desc: 'Key docs, webpages, and error notes seen today',
              prompt: 'Recap the key documents, web pages, and error messages I viewed today.',
            },
          ],
    [isZh],
  );

  const homeModeOptions = useMemo<{ value: 'inside' | 'agent'; label: string }[]>(
    () => [
      { value: 'inside', label: isZh ? '本机提问' : 'Ask Here' },
      { value: 'agent', label: isZh ? '外部 Agent (MCP)' : 'External Agent' },
    ],
    [isZh],
  );

  const handlePrefillBackfill = () => {
    setHomeMode('inside');
    setInput(
      isZh
        ? '今天 12:30 到 14:00 我在睡觉，14:00 到 14:30 在玩手机'
        : '12:30 to 14:00 sleeping, 14:00 to 14:30 on phone',
    );
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleNewChat = () => {
    switchConversationContext(null);
    setAttachedSegment(null);
    setAttachedFrame(null);
    setInput('');
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleCommitRename = async (convId: string) => {
    const clean = renameDraft.trim();
    setRenamingConvId(null);
    if (!clean) return;
    try {
      await screenRecord.aiRenameConversation(convId, clean);
      void qc.invalidateQueries({ queryKey: ['sr-ai-convs'] });
    } catch (err) {
      notify.error(err);
    }
  };

  const handleDeleteConv = async (id: string) => {
    const coord = sendCoordRef.current;
    const { cancelConvId } = coord.beginDelete(id);
    if (cancelConvId) {
      void screenRecord.aiCancel(cancelConvId);
      setStreaming((prev) => (prev?.convId === cancelConvId ? null : prev));
    }
    try {
      await screenRecord.aiDeleteConversation(id);
      const res = coord.completeDelete(id);
      if (res.cancelConvId) {
        void screenRecord.aiCancel(res.cancelConvId);
        setStreaming((prev) => (prev?.convId === res.cancelConvId ? null : prev));
      }
      if (res.clearedActive) {
        setActiveConvId(null);
        setStoppedTurn(null);
        setInlineError(null);
      }
      await qc.invalidateQueries({ queryKey: ['sr-ai-convs'] });
    } catch (err) {
      coord.failDelete(id);
      notify.error(err);
    }
  };

  const handleSend = useCallback(
    async (
      overridePrompt?: string,
      forceChat = false,
      overrideCtx?: { frame?: SrFrameItem | null; segment?: SrAiSegmentRef | null },
    ) => {
      const text = (overridePrompt ?? input).trim();
      const coord = sendCoordRef.current;
      if (!text || streaming || backfillParsing || !coord.canBeginSend()) return;

      const effectiveFrame = overrideCtx?.frame !== undefined ? overrideCtx.frame : attachedFrame;
      const effectiveSegment = overrideCtx?.segment !== undefined ? overrideCtx.segment : attachedSegment;

      if (!forceChat && !effectiveFrame && !effectiveSegment && looksLikeBackfillIntent(text)) {
        setBackfillParsing(true);
        setInput('');
        setActivePop(null);
        try {
          const res = await screenRecord.parseManualBackfill({
            dayKey: st.dayKey,
            prompt: text,
          });
          setBackfillCard({
            prompt: text,
            dayKey: res.dayKey,
            entries: res.entries,
            parserMode: res.parserMode,
            warning: res.warning,
            saving: false,
            savedIds: null,
          });
        } catch (err) {
          notify.error(err);
          setInput(text);
        } finally {
          setBackfillParsing(false);
        }
        return;
      }

      if (!aiReady) {
        onOpenAiSettings?.();
        return;
      }

      const started = coord.beginSend();
      if (!started) return;
      const { token: myStreamSeq } = started;

      let targetConvId = started.targetConvId;
      if (!targetConvId) {
        try {
          const created = await screenRecord.aiCreateConversation({
            title: text.slice(0, 28),
            scopeKind,
            scopeDayKey: effectiveSegment?.dayKey ?? st.dayKey,
          });
          if (!coord.isTokenCurrent(myStreamSeq)) {
            return;
          }
          await qc.invalidateQueries({ queryKey: ['sr-ai-convs'] });
          if (!coord.isTokenCurrent(myStreamSeq)) {
            return;
          }
          targetConvId = created.id;
        } catch (err) {
          if (coord.abortPrepare(myStreamSeq)) {
            notify.error(err);
          }
          return;
        }
      }

      if (!coord.finishPrepare(myStreamSeq, targetConvId)) {
        return;
      }
      setActiveConvId(targetConvId);

      const segIdToSend = effectiveSegment?.id ?? null;
      const frameCtx = effectiveFrame;
      const dayForSend = effectiveSegment?.dayKey ?? st.dayKey;

      setInput('');
      setAttachedSegment(null);
      setAttachedFrame(null);
      setActivePop(null);
      setStoppedTurn(null);
      setInlineError(null);
      stickRef.current = true;
      setShowScrollBtn(false);

      // 乐观展示刚发出的用户消息（包含附带截帧与动态上下文）
      const optimisticUser: SrAiMessage = {
        id: -Date.now(),
        convId: targetConvId,
        role: 'user',
        content: text,
        reasoning: null,
        evidence: frameCtx ? { frames: [frameCtx], segments: [] } : { frames: [], segments: [] },
        attachedSegment: effectiveSegment,
        modelLabel: null,
        createdAt: Date.now(),
      };
      qc.setQueryData<SrAiMessage[]>(['sr-ai-msgs', targetConvId], (prev = []) => [...prev, optimisticUser]);

      const sendStartedAt = Date.now();
      const clientKey = `st-turn-${sendStartedAt}-${myStreamSeq}`;
      let recordedThoughtMs: number | null = null;
      let confirmedUserMsgId: number | null = null;

      setStreaming({
        convId: targetConvId,
        clientKey,
        model: chatModelLabel ?? '',
        text: '',
        reasoning: '',
        evidence: frameCtx ? { frames: [frameCtx], segments: [] } : { frames: [], segments: [] },
        stage: 'retrieving',
        startedAt: sendStartedAt,
        thoughtMs: null,
        promptForRetry: text,
        attachedFrame: frameCtx,
        attachedSegment: effectiveSegment,
      });

      try {
        // 注意：Rust 端 `screen_record_ai_send` 派生异步流式任务后立即返回 Ok(())，
        // 真正的流结束由 Channel 的 `done` / `error` 或用户 `handleStop` / 切换会话触发，绝不能在 finally 提前清空 streaming！
        await screenRecord.aiSend(
          {
            convId: targetConvId,
            content: text,
            scopeKind,
            scopeDayKey: dayForSend,
            attachedSegmentId: segIdToSend,
            attachedFrameId: frameCtx?.id ?? null,
          },
          (ev) => {
            const isCurrent = coord.shouldApplyEvent(myStreamSeq, targetConvId);
            if (!isCurrent) {
              if (ev.type === 'done') {
                void qc.invalidateQueries({ queryKey: ['sr-ai-msgs', targetConvId] });
                void qc.invalidateQueries({ queryKey: ['sr-ai-convs'] });
              }
              return;
            }
            if (ev.type === 'start') {
              confirmedUserMsgId = ev.userMsgId;
              setStreaming((prev) =>
                prev && prev.convId === targetConvId ? { ...prev, model: ev.model } : prev,
              );
            } else if (ev.type === 'evidence') {
              setStreaming((prev) =>
                prev && prev.convId === targetConvId
                  ? {
                      ...prev,
                      evidence: ev.evidence,
                      stage: prev.stage === 'retrieving' ? 'evidence' : prev.stage,
                    }
                  : prev,
              );
            } else if (ev.type === 'reasoning') {
              setStreaming((prev) =>
                prev && prev.convId === targetConvId
                  ? {
                      ...prev,
                      reasoning: prev.reasoning + ev.text,
                      stage: prev.text ? 'writing' : 'reasoning',
                    }
                  : prev,
              );
            } else if (ev.type === 'delta') {
              if (recordedThoughtMs === null) {
                recordedThoughtMs = Math.max(700, Date.now() - sendStartedAt);
              }
              const capturedMs = recordedThoughtMs;
              setStreaming((prev) =>
                prev && prev.convId === targetConvId
                  ? {
                      ...prev,
                      text: prev.text + ev.text,
                      stage: 'writing',
                      thoughtMs: prev.thoughtMs ?? capturedMs,
                    }
                  : prev,
              );
            } else if (ev.type === 'done') {
              const finalMs = recordedThoughtMs ?? Math.max(700, Date.now() - sendStartedAt);
              stableKeyByMsgIdRef.current.set(ev.message.id, clientKey);
              committedThoughtMsRef.current.set(targetConvId, finalMs);
              setMsgThoughtMs((prev) => ({ ...prev, [ev.message.id]: finalMs }));
              // 原子写入缓存并清除 streaming，让同一个 key 承载组件从流式自然定型，零白闪零跳动
              qc.setQueryData<SrAiMessage[]>(['sr-ai-msgs', targetConvId], (prev = []) =>
                mergeCommittedReply(prev, ev.message, confirmedUserMsgId),
              );
              coord.finishStream(myStreamSeq, targetConvId);
              setStreaming((prev) => (prev?.convId === targetConvId ? null : prev));
              void qc.invalidateQueries({ queryKey: ['sr-ai-convs'] });
            } else if (ev.type === 'error') {
              coord.finishStream(myStreamSeq, targetConvId);
              setStreaming((prev) => (prev?.convId === targetConvId ? null : prev));
              setInlineError({
                convId: targetConvId,
                message: ev.message,
                prompt: text,
                attachedFrame: frameCtx,
                attachedSegment: effectiveSegment,
              });
              void qc.invalidateQueries({ queryKey: ['sr-ai-msgs', targetConvId] });
            }
          },
        );
      } catch (err) {
        if (coord.shouldApplyEvent(myStreamSeq, targetConvId)) {
          coord.finishStream(myStreamSeq, targetConvId);
          setStreaming((prev) => (prev?.convId === targetConvId ? null : prev));
          setInlineError({
            convId: targetConvId,
            message: err instanceof Error ? err.message : String(err),
            prompt: text,
            attachedFrame: frameCtx,
            attachedSegment: effectiveSegment,
          });
        }
      }
    },
    [
      aiReady,
      attachedFrame,
      attachedSegment,
      chatModelLabel,
      input,
      onOpenAiSettings,
      qc,
      scopeKind,
      st.dayKey,
      streaming,
      backfillParsing,
    ],
  );

  const handleConfirmInlineBackfill = async () => {
    if (!backfillCard || backfillCard.saving || backfillCard.entries.length === 0) return;
    setBackfillCard((prev) => (prev ? { ...prev, saving: true } : prev));
    try {
      const res = await screenRecord.applyManualBackfill(backfillCard.entries, 'fill_gaps_only');
      setBackfillCard((prev) => (prev ? { ...prev, saving: false, savedIds: res.createdIds } : prev));
      void qc.invalidateQueries({ queryKey: ['sr-day', backfillCard.dayKey] });
      void qc.invalidateQueries({ queryKey: ['sr-sidebar', backfillCard.dayKey] });
      notify.success(
        isZh
          ? `已补充 ${res.insertedCount} 条记录（来源备注：手动）`
          : `Saved ${res.insertedCount} manual entr${res.insertedCount === 1 ? 'y' : 'ies'}`,
      );
    } catch (err) {
      setBackfillCard((prev) => (prev ? { ...prev, saving: false } : prev));
      notify.error(err);
    }
  };

  const handleUndoInlineBackfill = async () => {
    if (!backfillCard?.savedIds?.length) return;
    try {
      await screenRecord.deleteManualSessions(backfillCard.savedIds);
      void qc.invalidateQueries({ queryKey: ['sr-day', backfillCard.dayKey] });
      void qc.invalidateQueries({ queryKey: ['sr-sidebar', backfillCard.dayKey] });
      setBackfillCard(null);
      notify.info(isZh ? '已撤销本次手动补充' : 'Undid manual backfill');
    } catch (err) {
      notify.error(err);
    }
  };

  const handleStop = () => {
    const { cancelConvId } = sendCoordRef.current.stopActiveStream();
    const stopId = cancelConvId ?? streaming?.convId ?? null;
    if (!stopId) return;
    void screenRecord.aiCancel(stopId);
    // 保留已经生成的半截回复，用户可复制或重新生成，而不是点击停止后文字瞬间蒸发
    if (streaming && streaming.convId === stopId && streaming.text.trim()) {
      setStoppedTurn({
        convId: streaming.convId,
        clientKey: streaming.clientKey,
        model: streaming.model,
        text: streaming.text,
        reasoning: streaming.reasoning,
        evidence: streaming.evidence,
        thoughtMs: streaming.thoughtMs ?? Math.max(700, Date.now() - streaming.startedAt),
        promptForRetry: streaming.promptForRetry,
      });
    }
    setStreaming(null);
  };

  const handleCopyReply = (key: number | string, content: string) => {
    void clipboard
      .copyText(content)
      .then(() => setCopiedMsgId(key))
      .catch(notify.error);
  };

  const handleSaveReplyToNote = (msg: Pick<SrAiMessage, 'content' | 'evidence'>) => {
    const firstLine = msg.content
      .replace(/[#*`>-]/g, '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    const title = (firstLine ?? (isZh ? '屏幕记忆回答' : 'Screen Memory Note')).slice(0, 34);
    void notes
      .quickCreate({
        title,
        body: msg.content,
        openWindow: false,
      })
      .then(() => notify.success(isZh ? '已保存至 ClipFlow 便签' : 'Saved to ClipFlow Notes'))
      .catch(notify.error);
  };

  const hasThread =
    messages.length > 0 ||
    streaming !== null ||
    stoppedTurn !== null ||
    inlineError !== null ||
    backfillCard !== null ||
    backfillParsing;

  const activeConvTitle = activeConvId
    ? conversations.find((c) => c.id === activeConvId)?.title || ''
    : '';

  // 找到最后一条助手消息，用于在底部展示 2–3 条自然追问建议
  const lastAssistantMsg = useMemo(() => {
    if (streaming || stoppedTurn || inlineError || messages.length === 0) return null;
    const last = messages[messages.length - 1];
    return last && last.role === 'assistant' ? last : null;
  }, [messages, streaming, stoppedTurn, inlineError]);

  const followUps = useMemo(
    () => (lastAssistantMsg ? buildFollowUpSuggestions(lastAssistantMsg, isZh) : []),
    [lastAssistantMsg, isZh],
  );

  // 为最后一条助手消息找对应的用户提问（供「重新生成」按钮使用）
  const lastUserPrompt = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m && m.role === 'user') return m;
    }
    return null;
  }, [messages]);

  const nowMs = Date.now();

  // 共享的 Apple 风格自适应高度输入框组件（空态居中呈现、对话态锚定底部）
  const composerNode = (
    <div className={`st-ai-composer${hasThread ? ' is-docked' : ' is-hero'}`}>
      {attachedSegment && (
        <div className="st-ai-attached-bar">
          <Clock size={12} />
          <span className="cn-numeric">
            {attachedSegment.dayKey} {fmtHm(attachedSegment.startMs)}–{fmtHm(attachedSegment.endMs)}
          </span>
          <strong className="cn-truncate st-sensitive">{attachedSegment.title}</strong>
          <button
            type="button"
            className="st-icon-btn"
            style={{ width: 20, height: 20, marginLeft: 'auto' }}
            aria-label={isZh ? '移除关联动态' : 'Remove context'}
            onClick={() => setAttachedSegment(null)}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {attachedFrame && (
        <div className="st-ai-attached-bar">
          <button
            type="button"
            className="st-ai-attached-thumb"
            title={isZh ? '查看大图' : 'Preview frame'}
            onClick={() => onOpenLightbox?.([attachedFrame], 0)}
          >
            <img
              src={srThumbUrl(attachedFrame.id, attachedFrame.fileRev, attachedFrame.relPath)}
              alt=""
              className="st-sensitive"
            />
          </button>
          <span className="cn-numeric">{formatFrameDateStamp(attachedFrame.tsMs, nowMs, isZh)}</span>
          <strong className="cn-truncate st-sensitive">
            {attachedFrame.appName}
            {attachedFrame.subwindowName ? ` · ${attachedFrame.subwindowName}` : ''}
          </strong>
          {!attachedFrame.ocrText?.trim() && (
            <span className="st-ai-attached-warn">
              {isZh ? '待补识文字' : 'No OCR yet'}
            </span>
          )}
          <button
            type="button"
            className="st-icon-btn"
            style={{ width: 20, height: 20, marginLeft: 'auto' }}
            aria-label={isZh ? '移除关联画面' : 'Remove frame'}
            onClick={() => setAttachedFrame(null)}
          >
            <X size={12} />
          </button>
        </div>
      )}

      <textarea
        ref={inputRef}
        className="st-ai-input"
        rows={2}
        value={input}
        aria-label={isZh ? '向屏幕记忆助手提问' : 'Ask Screen Memory Assistant'}
        placeholder={
          attachedFrame
            ? isZh
              ? `针对 ${fmtHm(attachedFrame.tsMs)} 的画面提问…`
              : `Ask about the ${fmtHm(attachedFrame.tsMs)} moment…`
            : attachedSegment
              ? isZh
                ? '针对这段记录提问…（Enter 发送，Shift+Enter 换行）'
                : 'Ask about this segment… (Enter to send)'
              : isZh
                ? '问刚才看过的画面、今天做了什么，或直接补录空白时段…'
                : 'Ask about your screen history, Life journal, or fill blank time…'
        }
        onChange={(e) => setInput(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && activePop) {
            e.preventDefault();
            setActivePop(null);
            return;
          }
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void handleSend();
          }
        }}
      />

      <div className="st-ai-composer__foot">
        <div className="st-ai-composer__controls" ref={controlsWrapRef}>
          <button
            type="button"
            aria-expanded={activePop === 'frames'}
            aria-haspopup="dialog"
            className={`st-ai-tool-btn${activePop === 'frames' || attachedFrame ? ' is-on' : ''}`}
            onClick={() => setActivePop((v) => (v === 'frames' ? null : 'frames'))}
            title={isZh ? '从历史画面中搜索并附带一张截图提问' : 'Search & attach a historical capture'}
          >
            <ImageIcon size={12} />
            <span>{isZh ? '画面' : 'Frame'}</span>
          </button>

          <button
            type="button"
            aria-expanded={activePop === 'skills'}
            aria-haspopup="menu"
            className={`st-ai-tool-btn${activePop === 'skills' ? ' is-on' : ''}`}
            onClick={() => setActivePop((v) => (v === 'skills' ? null : 'skills'))}
            title={isZh ? '快捷指令' : 'Quick commands'}
          >
            <Slash size={11.5} />
            <span>{isZh ? '快捷' : 'Commands'}</span>
          </button>

          {activePop === 'frames' && (
            <FramePickerPopover
              dayKey={st.dayKey}
              isZh={isZh}
              onPick={(frame) => {
                setAttachedSegment(null);
                setAttachedFrame(frame);
                requestAnimationFrame(() => inputRef.current?.focus());
              }}
              onClose={() => setActivePop(null)}
            />
          )}

          {activePop === 'skills' && (
            <div className="st-ai-skills-pop" role="menu">
              <button
                type="button"
                role="menuitem"
                className="st-ai-skill-item"
                onClick={() => {
                  setActivePop(null);
                  handlePrefillBackfill();
                }}
              >
                <Clock size={13} style={{ color: 'var(--cn-accent)' }} />
                <div>
                  <strong>{isZh ? '用一句话补充空白时段' : 'Fill blank time in plain words'}</strong>
                  <span>{isZh ? '例如：中午在睡觉、刚才玩手机，确认后记为手动' : 'Describe offline time like sleep or phone'}</span>
                </div>
              </button>
              <button
                type="button"
                role="menuitem"
                className="st-ai-skill-item"
                onClick={() => {
                  setActivePop(null);
                  void screenRecord
                    .lifeGenerate(st.dayKey)
                    .then(() => {
                      void qc.invalidateQueries({ queryKey: ['sr-life-overview'] });
                      notify.success(isZh ? '已生成手记并写入本机文件夹' : 'Journal saved to Life folder');
                      st.navigate('life');
                    })
                    .catch(notify.error);
                }}
              >
                <BookOpen size={13} style={{ color: '#f59e0b' }} />
                <div>
                  <strong>{isZh ? '整理今日手记并写入本机' : 'Distill day into Life folder'}</strong>
                  <span>{isZh ? '自动归纳为本机纯文本 daily/*.md' : 'Write plain Markdown daily/*.md'}</span>
                </div>
              </button>
              {quickPrompts.map((qp) => {
                const Icon = qp.icon;
                return (
                  <button
                    key={qp.title}
                    type="button"
                    role="menuitem"
                    className="st-ai-skill-item"
                    onClick={() => {
                      setActivePop(null);
                      void handleSend(qp.prompt);
                    }}
                  >
                    <Icon size={13} style={{ color: 'var(--st-ink-2)' }} />
                    <div>
                      <strong>{qp.title}</strong>
                      <span>{qp.desc}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          <div className="st-ai-scope-track" role="group" aria-label={isZh ? '检索范围' : 'Memory scope'}>
            {(
              [
                { id: 'day', label: isZh ? `当天 ${st.dayKey.slice(5)}` : `Day ${st.dayKey.slice(5)}` },
                { id: 'week', label: isZh ? '近 7 天' : '7d' },
                { id: 'all', label: isZh ? '全部' : 'All' },
              ] as { id: ScopeKind; label: string }[]
            ).map((sc) => (
              <button
                key={sc.id}
                type="button"
                aria-pressed={scopeKind === sc.id}
                className={`st-ai-scope-tab${scopeKind === sc.id ? ' is-on' : ''}`}
                onClick={() => setScopeKind(sc.id)}
              >
                {sc.label}
              </button>
            ))}
          </div>
        </div>

        <div className="st-ai-composer__send-wrap">
          {!streaming && (
            <span className="st-ai-send-hint" aria-hidden="true">
              {isZh ? 'Enter 发送' : 'Enter'}
            </span>
          )}
          {streaming ? (
            <button
              type="button"
              className="st-ai-send-circle is-stop"
              aria-label={isZh ? '停止生成' : 'Stop generating'}
              title={isZh ? '停止生成' : 'Stop generating'}
              onClick={handleStop}
            >
              <Square size={10} fill="currentColor" />
            </button>
          ) : (
            <button
              type="button"
              className="st-ai-send-circle"
              disabled={!input.trim()}
              aria-label={isZh ? '发送' : 'Send'}
              title={isZh ? '发送 (Enter)' : 'Send (Enter)'}
              onClick={() => void handleSend()}
            >
              <ArrowUp size={15} strokeWidth={2.2} />
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div className={`st-ai-shell${railOpen ? '' : ' is-rail-closed'}`}>
      {/* 左侧历史对话栏 */}
      <aside className="st-ai-rail" aria-hidden={!railOpen}>
        <div className="st-ai-rail__head">
          <span className="st-ai-rail__label">{isZh ? '对话记录' : 'History'}</span>
          <div className="st-ai-rail__acts">
            <button
              type="button"
              className="st-icon-btn"
              style={{ width: 26, height: 26 }}
              data-tip={isZh ? '新建对话' : 'New conversation'}
              aria-label={isZh ? '新建对话' : 'New conversation'}
              onClick={handleNewChat}
            >
              <SquarePen size={13.5} strokeWidth={1.6} />
            </button>
            <button
              type="button"
              className="st-icon-btn"
              style={{ width: 26, height: 26 }}
              data-tip={isZh ? '收起历史栏' : 'Hide history'}
              aria-label={isZh ? '收起历史栏' : 'Hide history'}
              onClick={() => setRailOpen(false)}
            >
              <PanelLeftClose size={13.5} strokeWidth={1.6} />
            </button>
          </div>
        </div>

        <div className="st-ai-rail__list">
          {conversations.length === 0 ? (
            <div className="st-ai-rail__empty">
              <History size={16} strokeWidth={1.4} style={{ opacity: 0.4 }} />
              <span>{isZh ? '开始提问后会保存在这里' : 'Past threads appear here'}</span>
            </div>
          ) : (
            conversations.map((cv) => {
              const isRenaming = renamingConvId === cv.id;
              return (
                <div
                  key={cv.id}
                  role="button"
                  tabIndex={railOpen ? 0 : -1}
                  className={`st-ai-conv-item${activeConvId === cv.id ? ' is-on' : ''}`}
                  onClick={() => {
                    if (isRenaming) return;
                    switchConversationContext(cv.id);
                    if (cv.scopeKind === 'day' || cv.scopeKind === 'week' || cv.scopeKind === 'all') {
                      setScopeKind(cv.scopeKind);
                    }
                  }}
                  onDoubleClick={() => {
                    setRenamingConvId(cv.id);
                    setRenameDraft(cv.title);
                  }}
                  onKeyDown={(e) => {
                    if (isRenaming) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      switchConversationContext(cv.id);
                      if (cv.scopeKind === 'day' || cv.scopeKind === 'week' || cv.scopeKind === 'all') {
                        setScopeKind(cv.scopeKind);
                      }
                    }
                  }}
                >
                  {isRenaming ? (
                    <input
                      className="st-ai-conv-rename"
                      autoFocus
                      value={renameDraft}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={() => void handleCommitRename(cv.id)}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === 'Enter') void handleCommitRename(cv.id);
                        if (e.key === 'Escape') setRenamingConvId(null);
                      }}
                    />
                  ) : (
                    <>
                      <span className="st-ai-conv-title cn-truncate st-sensitive">{cv.title}</span>
                      <span className="st-ai-conv-time cn-numeric">
                        {formatRelativeConvTime(cv.updatedAt, nowMs, isZh)}
                      </span>
                      <span className="st-ai-conv-acts">
                        <button
                          type="button"
                          className="st-ai-conv-del"
                          aria-label={isZh ? '重命名对话' : 'Rename conversation'}
                          onClick={(e) => {
                            e.stopPropagation();
                            setRenamingConvId(cv.id);
                            setRenameDraft(cv.title);
                          }}
                        >
                          <Pencil size={11} />
                        </button>
                        <button
                          type="button"
                          className="st-ai-conv-del"
                          aria-label={isZh ? '删除对话' : 'Delete conversation'}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteConv(cv.id);
                          }}
                        >
                          <Trash2 size={11.5} />
                        </button>
                      </span>
                    </>
                  )}
                </div>
              );
            })
          )}
        </div>
      </aside>

      {/* 右侧对话舞台 */}
      <div className="st-ai-main">
        {/* 轻量无边框控制条 */}
        <div className="st-ai-topbar">
          <div className="st-ai-topbar__left">
            {!railOpen && (
              <button
                type="button"
                className="st-ai-ghost-pill"
                onClick={() => setRailOpen(true)}
                data-tip={isZh ? '查看历史对话' : 'Show history'}
              >
                <PanelLeft size={13.5} strokeWidth={1.6} />
                <span>{isZh ? '历史' : 'History'}</span>
                {conversations.length > 0 && (
                  <span className="st-ai-ghost-pill__cnt cn-numeric">{conversations.length}</span>
                )}
              </button>
            )}
            {hasThread && (
              <button
                type="button"
                className="st-ai-ghost-pill"
                onClick={handleNewChat}
                data-tip={isZh ? '开启新对话' : 'New chat'}
              >
                <SquarePen size={13} strokeWidth={1.6} />
                <span>{isZh ? '新对话' : 'New'}</span>
              </button>
            )}
            {activeConvTitle && (
              <span className="st-ai-topbar__crumb cn-truncate st-sensitive">{activeConvTitle}</span>
            )}
          </div>

          <div className="st-ai-topbar__right">
            {onOpenImageSearch && (
              <button
                type="button"
                className="st-ai-ghost-pill"
                onClick={onOpenImageSearch}
                data-tip={isZh ? '按画面 OCR 文字或应用搜索历史截图' : 'Search historical captures'}
              >
                <Search size={12.5} strokeWidth={1.7} />
                <span>{isZh ? '搜画面' : 'Search Frames'}</span>
              </button>
            )}

            <button
              type="button"
              className="st-ai-model-pill"
              onClick={() => onOpenAiSettings?.()}
              data-tip={healthSnap?.chat.message || (isZh ? '前往主设置切换或检测模型' : 'Configure chat model')}
            >
              <span
                className={`st-ais-dot ${
                  healthSnap?.chat.state === 'ready'
                    ? 'is-ready'
                    : healthSnap?.chat.state === 'error'
                      ? 'is-error'
                      : healthSnap?.chat.state === 'offline'
                        ? 'is-offline'
                        : 'is-idle'
                }`}
                aria-hidden="true"
              />
              <span className="cn-truncate">{chatModelLabel || (isZh ? '未配置模型' : 'Select model')}</span>
              <SlidersHorizontal size={11.5} style={{ opacity: 0.55, flex: 'none' }} />
            </button>
          </div>
        </div>

        {/* 未配置 AI 时的轻量提示条 */}
        {!aiReady && (
          <div className="st-ai-setup-wrap">
            <div className="st-ai-setup-banner">
              <div className="st-ai-setup-banner__text">
                <strong>{isZh ? '连接一个模型服务后即可开始提问' : 'Connect a model service to start chatting'}</strong>
                <span>
                  {isZh
                    ? '支持 OpenAI 兼容接口（DeepSeek / 通义 / Kimi / 硅基流动 / Ollama）与 Anthropic，密钥仅存本机。'
                    : 'Supports OpenAI-compatible endpoints and Anthropic; keys stay encrypted locally.'}
                </span>
              </div>
              <Button size="sm" variant="primary" icon={Settings2} onClick={() => onOpenAiSettings?.()}>
                {isZh ? '前往设置' : 'Settings'}
              </Button>
            </div>
          </div>
        )}

        {/* 对话内容区 / 居中聚焦空态首页 */}
        <div
          ref={threadRef}
          className={`st-ai-thread${hasThread ? '' : ' is-home'}`}
          onScroll={handleThreadScroll}
        >
          {!hasThread ? (
            <div className="st-ai-home">
              <header className="st-ai-home__hero">
                <div className="st-ai-home__orb" aria-hidden="true">
                  <Sparkles size={17} strokeWidth={1.7} />
                </div>
                <h2 className="st-ai-home__title">
                  {isZh ? '想回顾今天，还是找哪段记录？' : 'What would you like to revisit?'}
                </h2>
                <p className="st-ai-home__sub">
                  {isZh
                    ? '结合本机屏幕画面与日常手记作答，每条线索都可直接点回原图。'
                    : 'Grounded in your local screen history and Life journal—every citation links back to the frame.'}
                </p>

                <div className="st-ai-home__seg">
                  <ScreenTimeSegmented
                    options={homeModeOptions}
                    value={homeMode}
                    onChange={setHomeMode}
                    ariaLabel={isZh ? '提问方式' : 'Assistant mode'}
                  />
                </div>
              </header>

              {homeMode === 'inside' ? (
                <div className="st-ai-home__body">
                  {composerNode}

                  <div className="st-ai-starters">
                    {quickPrompts.map((qp) => {
                      const Icon = qp.icon;
                      return (
                        <button
                          key={qp.title}
                          type="button"
                          className="st-ai-starter"
                          onClick={() => void handleSend(qp.prompt)}
                        >
                          <span className={`st-ai-starter__ico is-${qp.tone}`} aria-hidden="true">
                            <Icon size={14} strokeWidth={1.7} />
                          </span>
                          <span className="st-ai-starter__copy">
                            <strong>{qp.title}</strong>
                            <span>{qp.desc}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <button
                    type="button"
                    className="st-ai-backfill-bar"
                    onClick={handlePrefillBackfill}
                  >
                    <Clock size={14} strokeWidth={1.7} className="st-ai-backfill-bar__ico" />
                    <span className="st-ai-backfill-bar__text">
                      <strong>{isZh ? '补充空白时段' : 'Fill blank time'}</strong>
                      <span>
                        {isZh
                          ? '一句话记录睡觉、玩手机或线下开会，确认后写入时间线'
                          : 'Log sleep, phone time, or offline meetings in plain words'}
                      </span>
                    </span>
                    <ArrowRight size={13} className="st-ai-backfill-bar__arr" />
                  </button>
                </div>
              ) : (
                <div className="st-ai-agent-box">
                  <div className="st-ai-agent-term">
                    <div className="st-ai-agent-term__head">
                      <span className="st-ai-agent-dots" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                      </span>
                      <span>Claude Code · Cursor · Codex</span>
                      <span className={`st-ai-mcp-state${mcpStatus?.running ? ' is-on' : ''}`}>
                        {mcpStatus?.running
                          ? isZh
                            ? 'MCP 运行中'
                            : 'MCP Live'
                          : isZh
                            ? 'MCP 未开启'
                            : 'MCP Off'}
                      </span>
                    </div>
                    <div className="st-ai-agent-term__body">
                      <div>&gt; {isZh ? '刚才改的那个屏幕时间 CSS 在哪个文件？' : 'What did I change in screen-time CSS earlier?'}</div>
                      <div style={{ color: '#4ade80' }}>
                        ● MCP(clipflow · search_screen_memory / get_screen_frame / list_notes / read_life_journal)
                      </div>
                      <div style={{ color: 'rgba(255,255,255,0.58)', paddingLeft: 12 }}>
                        └ {isZh ? '从本机记忆与 Life/daily 中匹配 3 个瞬间' : 'Found 3 moments in your local memory & Life folder'}
                      </div>
                    </div>
                  </div>

                  <div className="st-ai-agent-actions">
                    <button
                      type="button"
                      className="st-pill-btn st-pill-btn--primary"
                      onClick={() => {
                        const cfg = JSON.stringify(
                          {
                            mcpServers: {
                              clipflow: mcpStatus?.running
                                ? {
                                    url: mcpStatus.url,
                                    headers: { Authorization: `Bearer ${mcpStatus.token}` },
                                  }
                                : { command: mcpStatus?.command || 'DATO OCR', args: ['--mcp'] },
                            },
                          },
                          null,
                          2,
                        );
                        void clipboard
                          .copyText(cfg)
                          .then(() =>
                            notify.success(
                              isZh
                                ? '已复制 MCP 配置（支持 Claude Code / Cursor / Codex）'
                                : 'MCP config copied to clipboard',
                            ),
                          )
                          .catch(notify.error);
                      }}
                    >
                      <Copy size={12} />
                      <span>{isZh ? '复制 MCP 配置' : 'Copy MCP Config'}</span>
                    </button>
                    <button
                      type="button"
                      className="st-pill-btn"
                      onClick={() => void screenRecord.lifeOpenFolder().catch(notify.error)}
                    >
                      <FolderOpen size={12} />
                      <span>{isZh ? '打开本机手记目录' : 'Open Life Folder'}</span>
                    </button>
                    <button
                      type="button"
                      className="st-pill-btn"
                      onClick={() => st.navigate('life')}
                    >
                      <BookOpen size={12} />
                      <span>{isZh ? '查看日常手记' : 'Open Life'}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="st-ai-msgs">
              {messages.map((msg) => {
                const stableKey = stableKeyByMsgIdRef.current.get(msg.id) ?? String(msg.id);
                if (msg.role === 'user') {
                  const userFrames = msg.evidence.frames ?? [];
                  return (
                    <div key={stableKey} className="st-ai-msg is-user">
                      <div className="st-ai-user-bubble">
                        {msg.attachedSegment && (
                          <button
                            type="button"
                            className="st-ai-attach-chip"
                            onClick={() => onJumpSegment?.(msg.attachedSegment!)}
                          >
                            <Clock size={11} />
                            <span className="cn-numeric">
                              {fmtHm(msg.attachedSegment.startMs)}–{fmtHm(msg.attachedSegment.endMs)}
                            </span>
                            <span className="cn-truncate st-sensitive">{msg.attachedSegment.title}</span>
                          </button>
                        )}
                        {userFrames.length > 0 && (
                          <div className="st-ai-user-frames">
                            {userFrames.slice(0, 2).map((f, idx) => (
                              <button
                                key={f.id}
                                type="button"
                                className="st-ai-user-frame-chip"
                                onClick={() => onOpenLightbox?.(userFrames, idx)}
                              >
                                <img
                                  src={srThumbUrl(f.id, f.fileRev, f.relPath)}
                                  alt=""
                                  loading="lazy"
                                  decoding="async"
                                  className="st-sensitive"
                                />
                                <span className="st-ai-user-frame-meta">
                                  <strong className="cn-truncate st-sensitive">{f.appName}</strong>
                                  <span className="cn-numeric">{formatFrameDateStamp(f.tsMs, nowMs, isZh)}</span>
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                        <div className="st-ai-user-text">{msg.content}</div>
                      </div>
                    </div>
                  );
                }

                const wasLive = stableKeyByMsgIdRef.current.has(msg.id);
                const msgSteps = buildMemoryThoughtSteps(msg.evidence, isZh);
                const savedDurationMs = msgThoughtMs[msg.id] ?? null;
                const hasThought = Boolean(msg.reasoning) || msgSteps.length > 0 || savedDurationMs !== null || wasLive;
                const isLastAssistant = lastAssistantMsg?.id === msg.id;
                const isCopied = copiedMsgId === msg.id;

                return (
                  <div key={stableKey} className="st-ai-msg is-assistant">
                    <div className="st-ai-avatar">
                      <Sparkles size={13} />
                    </div>
                    <div className="st-ai-asst-col">
                      {hasThought && (
                        <ThoughtMatrix
                          active={false}
                          reasoning={msg.reasoning}
                          steps={msgSteps}
                          durationMs={savedDurationMs}
                          seed={stableKey}
                          doneVerb={msg.reasoning ? undefined : isZh ? '已检索记忆' : 'Memory trace'}
                        />
                      )}

                      <AssistantStreamMarkdown content={msg.content} streaming={false} isZh={isZh} />

                      <EvidenceTray
                        evidence={msg.evidence}
                        isZh={isZh}
                        animateRecall={wasLive}
                        runKey={stableKey}
                        onOpenLightbox={onOpenLightbox}
                        onJumpSegment={onJumpSegment}
                      />

                      <div className="st-ai-msg-foot">
                        {msg.modelLabel && <span className="st-ai-msg-model">{msg.modelLabel}</span>}
                        <div className="st-ai-msg-acts">
                          <button
                            type="button"
                            className={`st-dy-link-btn${isCopied ? ' is-copied' : ''}`}
                            onClick={() => handleCopyReply(msg.id, msg.content)}
                          >
                            {isCopied ? <Check size={11.5} /> : <Copy size={11} />}
                            <span>{isCopied ? (isZh ? '已复制' : 'Copied') : isZh ? '复制' : 'Copy'}</span>
                          </button>
                          <button
                            type="button"
                            className="st-dy-link-btn"
                            onClick={() => handleSaveReplyToNote(msg)}
                          >
                            <StickyNote size={11} />
                            <span>{isZh ? '记为便签' : 'Note'}</span>
                          </button>
                          {isLastAssistant && lastUserPrompt && (
                            <button
                              type="button"
                              className="st-dy-link-btn"
                              onClick={() =>
                                void handleSend(lastUserPrompt.content, true, {
                                  frame: lastUserPrompt.evidence.frames[0] ?? null,
                                  segment: lastUserPrompt.attachedSegment ?? null,
                                })
                              }
                            >
                              <RotateCw size={11} />
                              <span>{isZh ? '重新生成' : 'Regenerate'}</span>
                            </button>
                          )}
                        </div>
                      </div>

                      {isLastAssistant && followUps.length > 0 && (
                        <div className="st-ai-followups">
                          {followUps.map((chip) => (
                            <button
                              key={chip.label}
                              type="button"
                              className="st-ai-followup-chip"
                              onClick={() => void handleSend(chip.prompt, true)}
                            >
                              <span>{chip.label}</span>
                              <ArrowRight size={11} />
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}

              {/* 正在流式输出的回复（与 Done 后共享同一个 clientKey，零闪跳） */}
              {streaming && (() => {
                const liveSteps = buildMemoryThoughtSteps(streaming.evidence, isZh);
                const isThinkingLive = !streaming.text;
                const liveHint = buildThinkingStatusLine(streaming.stage, streaming.evidence, isZh);
                return (
                  <div key={streaming.clientKey} className="st-ai-msg is-assistant">
                    <div className="st-ai-avatar is-live">
                      <Sparkles size={13} />
                    </div>
                    <div className="st-ai-asst-col">
                      <ThoughtMatrix
                        active={isThinkingLive}
                        reasoning={streaming.reasoning}
                        steps={liveSteps}
                        startedAt={streaming.startedAt}
                        durationMs={streaming.thoughtMs}
                        statusText={liveHint}
                        seed={streaming.clientKey}
                      />
                      {streaming.text && (
                        <AssistantStreamMarkdown
                          content={streaming.text}
                          streaming
                          isZh={isZh}
                        />
                      )}
                      <EvidenceTray
                        evidence={streaming.evidence}
                        isZh={isZh}
                        animateRecall
                        runKey={streaming.clientKey}
                        onOpenLightbox={onOpenLightbox}
                        onJumpSegment={onJumpSegment}
                      />
                    </div>
                  </div>
                );
              })()}

              {/* 用户手动停止后的已生成半截回复：保留可复制、可重试 */}
              {stoppedTurn && stoppedTurn.convId === activeConvId && !streaming && (
                <div key={stoppedTurn.clientKey} className="st-ai-msg is-assistant">
                  <div className="st-ai-avatar">
                    <Sparkles size={13} />
                  </div>
                  <div className="st-ai-asst-col">
                    <AssistantStreamMarkdown content={stoppedTurn.text} streaming={false} isZh={isZh} />
                    <EvidenceTray
                      evidence={stoppedTurn.evidence}
                      isZh={isZh}
                      onOpenLightbox={onOpenLightbox}
                      onJumpSegment={onJumpSegment}
                    />
                    <div className="st-ai-msg-foot is-visible">
                      <span className="st-ai-stopped-pill">
                        {isZh ? '已停止生成' : 'Generation stopped'}
                      </span>
                      <div className="st-ai-msg-acts">
                        <button
                          type="button"
                          className={`st-dy-link-btn${copiedMsgId === 'stopped' ? ' is-copied' : ''}`}
                          onClick={() => handleCopyReply('stopped', stoppedTurn.text)}
                        >
                          {copiedMsgId === 'stopped' ? <Check size={11.5} /> : <Copy size={11} />}
                          <span>{copiedMsgId === 'stopped' ? (isZh ? '已复制' : 'Copied') : isZh ? '复制' : 'Copy'}</span>
                        </button>
                        <button
                          type="button"
                          className="st-dy-link-btn"
                          onClick={() => {
                            const retryText = stoppedTurn.promptForRetry;
                            setStoppedTurn(null);
                            void handleSend(retryText, true);
                          }}
                        >
                          <RotateCw size={11} />
                          <span>{isZh ? '重新生成' : 'Regenerate'}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* 内联错误恢复卡 */}
              {inlineError && inlineError.convId === activeConvId && !streaming && (
                <div className="st-ai-inline-err" role="alert">
                  <AlertCircle size={15} className="st-ai-inline-err__ico" />
                  <div className="st-ai-inline-err__body">
                    <strong>{isZh ? '本次回复未能完成' : 'Could not complete reply'}</strong>
                    <span>{inlineError.message}</span>
                  </div>
                  <div className="st-ai-inline-err__acts">
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={RotateCw}
                      onClick={() => {
                        const errCtx = inlineError;
                        setInlineError(null);
                        void handleSend(errCtx.prompt, true, {
                          frame: errCtx.attachedFrame,
                          segment: errCtx.attachedSegment,
                        });
                      }}
                    >
                      {isZh ? '重试' : 'Retry'}
                    </Button>
                    <button
                      type="button"
                      className="st-icon-btn"
                      style={{ width: 24, height: 24 }}
                      aria-label={isZh ? '关闭提示' : 'Dismiss'}
                      onClick={() => setInlineError(null)}
                    >
                      <X size={13} />
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* 悬浮回到底部按钮（仅在对话较长且用户上翻阅读时显现） */}
        {hasThread && showScrollBtn && (
          <button
            type="button"
            className="st-ai-scroll-down"
            aria-label={isZh ? '回到底部' : 'Scroll to bottom'}
            title={isZh ? '回到底部' : 'Scroll to bottom'}
            onClick={scrollToBottom}
          >
            <ArrowDown size={14} strokeWidth={2} />
          </button>
        )}

        {/* 自然语言补录内嵌确认卡（人类确认后才原子入库，来源固定备注为手动） */}
        {(backfillParsing || backfillCard) && (
          <div className="st-ai-bf-wrap">
            {backfillParsing ? (
              <div className="st-ai-bf-card">
                <ThoughtMatrix
                  active
                  size="sm"
                  liveVerb={isZh ? '解析时段' : 'Parsing'}
                  statusText={isZh ? '正在结合当日空白区间解析你的活动说明…' : 'Parsing activity time ranges…'}
                  seed="ai-bf-parse"
                />
              </div>
            ) : (
              backfillCard && (
                <div className="st-ai-bf-card">
                  <div className="st-ai-bf-head">
                    <div>
                      <strong>
                        {backfillCard.savedIds
                          ? isZh
                            ? `已补充 ${backfillCard.savedIds.length} 条记录到时间线`
                            : `Added ${backfillCard.savedIds.length} manual record(s)`
                          : isZh
                            ? '确认补充空白时段'
                            : 'Confirm Blank-Time Backfill'}
                      </strong>
                      <span className="st-ai-bf-sub">「{backfillCard.prompt}」</span>
                    </div>
                    <span className="st-manual-src-pill">{isZh ? '来源：手动' : 'Manual'}</span>
                  </div>

                  {backfillCard.warning && (
                    <div className="st-bf-hint">{backfillCard.warning}</div>
                  )}

                  <div className="st-ai-bf-list">
                    {backfillCard.entries.map((entry, idx) => {
                      const fmtTimeInput = (ms: number) => {
                        const dt = new Date(ms);
                        return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
                      };
                      const toDayMs = (hhmm: string) => {
                        const [y, m, d] = backfillCard.dayKey.split('-').map(Number);
                        const [hh, mm] = hhmm.split(':').map(Number);
                        return new Date(y || 2026, (m || 1) - 1, d || 1, hh || 0, mm || 0).getTime();
                      };
                      return (
                        <div key={idx} className="st-ai-bf-item">
                          {backfillCard.savedIds ? (
                            <>
                              <span className="cn-numeric st-ai-bf-time">
                                {fmtHm(entry.startMs)}–{fmtHm(entry.endMs)}
                              </span>
                              <span className="st-ai-bf-summary">
                                <strong>{entry.note}</strong>
                                <em>{formatManualCategoryLabel(entry.manualTag, entry.stage, isZh)}</em>
                              </span>
                            </>
                          ) : (
                            <>
                              <input
                                className="st-input cn-numeric"
                                type="time"
                                style={{ width: 84, height: 28, fontSize: 12 }}
                                value={fmtTimeInput(entry.startMs)}
                                onChange={(e) =>
                                  setBackfillCard((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          entries: prev.entries.map((it, i) =>
                                            i === idx ? { ...it, startMs: toDayMs(e.target.value) } : it,
                                          ),
                                        }
                                      : prev,
                                  )
                                }
                              />
                              <span style={{ opacity: 0.45 }}>–</span>
                              <input
                                className="st-input cn-numeric"
                                type="time"
                                style={{ width: 84, height: 28, fontSize: 12 }}
                                value={fmtTimeInput(entry.endMs)}
                                onChange={(e) =>
                                  setBackfillCard((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          entries: prev.entries.map((it, i) =>
                                            i === idx ? { ...it, endMs: toDayMs(e.target.value) } : it,
                                          ),
                                        }
                                      : prev,
                                  )
                                }
                              />
                              <input
                                className="st-input"
                                style={{ flex: 1, height: 28, fontSize: 12.5, minWidth: 96 }}
                                value={entry.note}
                                onChange={(e) =>
                                  setBackfillCard((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          entries: prev.entries.map((it, i) =>
                                            i === idx ? { ...it, note: e.target.value } : it,
                                          ),
                                        }
                                      : prev,
                                  )
                                }
                              />
                              <Select
                                size="sm"
                                style={{ minWidth: 98 }}
                                ariaLabel={isZh ? '归类' : 'Category'}
                                value={entry.stage}
                                onChange={(v) =>
                                  setBackfillCard((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          entries: prev.entries.map((it, i) =>
                                            i === idx ? { ...it, stage: v as ScreenStage } : it,
                                          ),
                                        }
                                      : prev,
                                  )
                                }
                                options={[
                                  { value: 'away', label: isZh ? '休息离开' : 'Away' },
                                  { value: 'flow', label: isZh ? '深度' : 'Focus' },
                                  { value: 'create', label: isZh ? '工作' : 'Work' },
                                  { value: 'browse', label: isZh ? '浏览' : 'Browse' },
                                  { value: 'distract', label: isZh ? '娱乐' : 'Leisure' },
                                ]}
                              />
                              <input
                                className="st-input"
                                style={{ width: 92, height: 28, fontSize: 12 }}
                                value={entry.manualTag ?? ''}
                                placeholder={isZh ? '标签' : 'Tag'}
                                onChange={(e) =>
                                  setBackfillCard((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          entries: prev.entries.map((it, i) =>
                                            i === idx ? { ...it, manualTag: e.target.value || null } : it,
                                          ),
                                        }
                                      : prev,
                                  )
                                }
                              />
                              {backfillCard.entries.length > 1 && (
                                <button
                                  type="button"
                                  className="st-icon-btn"
                                  style={{ width: 24, height: 24 }}
                                  aria-label={isZh ? '移除此条' : 'Remove row'}
                                  onClick={() =>
                                    setBackfillCard((prev) =>
                                      prev
                                        ? { ...prev, entries: prev.entries.filter((_, i) => i !== idx) }
                                        : prev,
                                    )
                                  }
                                >
                                  <Trash2 size={12} />
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  <div className="st-ai-bf-foot">
                    {backfillCard.savedIds ? (
                      <>
                        <Button variant="secondary" size="sm" onClick={() => void handleUndoInlineBackfill()}>
                          {isZh ? '撤销' : 'Undo'}
                        </Button>
                        <Button variant="primary" size="sm" onClick={() => setBackfillCard(null)}>
                          {isZh ? '完成' : 'Done'}
                        </Button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="st-dy-link-btn"
                          onClick={() => {
                            const p = backfillCard.prompt;
                            setBackfillCard(null);
                            void handleSend(p, true);
                          }}
                        >
                          {isZh ? '改为普通问答' : 'Ask as chat instead'}
                        </button>
                        <div style={{ display: 'flex', gap: 6, marginLeft: 'auto' }}>
                          <Button variant="secondary" size="sm" onClick={() => setBackfillCard(null)}>
                            {isZh ? '取消' : 'Cancel'}
                          </Button>
                          <Button
                            variant="primary"
                            size="sm"
                            loading={backfillCard.saving}
                            onClick={() => void handleConfirmInlineBackfill()}
                          >
                            {isZh ? '确认写入时间线' : 'Save to Timeline'}
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                </div>
              )
            )}
          </div>
        )}

        {/* 底部输入框 */}
        {hasThread && <div className="st-ai-composer-wrap">{composerNode}</div>}
      </div>
    </div>
  );
}
