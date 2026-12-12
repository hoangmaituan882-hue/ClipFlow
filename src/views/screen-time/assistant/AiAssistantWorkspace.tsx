// 「屏幕时间 · AI 助手」独立对话工作区（基于本机屏幕记忆 RAG 检索与多轮流式问答）。
// 版权说明：会话栏 + 空态首页 + 范围标签 + 关联动态上下文 + 证据溯源交互设计参考 ScreenMemoDesktop (AGPL-3.0-only)。

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BookOpen,
  Bot,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FolderOpen,
  History,
  Image as ImageIcon,
  Loader2,
  MessageSquarePlus,
  PanelLeft,
  Send,
  Settings2,
  Slash,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { clipboard, screenRecord, system } from '@/lib/ipc';
import { assetUrl } from '@/lib/platform';
import { useSettings } from '@/lib/settings';
import type {
  SrAiEvidence,
  SrAiMessage,
  SrAiSegmentRef,
  SrFrameItem,
} from '@/lib/types';
import { notify } from '@/ui/overlays';

import { fmtHm } from '../moments/dynamicsModel';
import { useScreenTime } from '../useScreenTimeState';

type ScopeKind = 'day' | 'week' | 'all';

interface AiAssistantWorkspaceProps {
  onOpenLightbox?: (frames: SrFrameItem[], index: number) => void;
  onJumpSegment?: (seg: SrAiSegmentRef) => void;
  onOpenAiSettings?: () => void;
}

/** 轻量安全 Markdown 渲染（零 innerHTML，支持标题、列表、代码块、加粗与行内代码）。 */
function renderInline(text: string) {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return tokens.map((tok, i) => {
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
      return (
        <code key={i} className="st-ai-inline-code">
          {tok.slice(1, -1)}
        </code>
      );
    }
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      return <strong key={i}>{tok.slice(2, -2)}</strong>;
    }
    return <Fragment key={i}>{tok}</Fragment>;
  });
}

function SimpleMarkdown({ text }: { text: string }) {
  const blocks = useMemo(() => {
    const out: ({ kind: 'code'; lang: string; body: string } | { kind: 'text'; lines: string[] })[] = [];
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i] ?? '';
      if (line.trim().startsWith('```')) {
        const lang = line.trim().slice(3).trim();
        const buf: string[] = [];
        i += 1;
        while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
          buf.push(lines[i] ?? '');
          i += 1;
        }
        i += 1;
        out.push({ kind: 'code', lang, body: buf.join('\n') });
      } else {
        const buf: string[] = [];
        while (i < lines.length && !(lines[i] ?? '').trim().startsWith('```')) {
          buf.push(lines[i] ?? '');
          i += 1;
        }
        out.push({ kind: 'text', lines: buf });
      }
    }
    return out;
  }, [text]);

  return (
    <div className="st-ai-md">
      {blocks.map((blk, bi) => {
        if (blk.kind === 'code') {
          return (
            <pre key={bi} className="st-ai-code-block">
              {blk.lang && <span className="st-ai-code-lang">{blk.lang}</span>}
              <code>{blk.body}</code>
            </pre>
          );
        }
        return (
          <Fragment key={bi}>
            {blk.lines.map((line, li) => {
              const trimmed = line.trim();
              if (!trimmed) return <div key={li} style={{ height: 6 }} />;
              if (trimmed.startsWith('### ')) {
                return <h4 key={li}>{renderInline(trimmed.slice(4))}</h4>;
              }
              if (trimmed.startsWith('## ')) {
                return <h3 key={li}>{renderInline(trimmed.slice(3))}</h3>;
              }
              if (trimmed.startsWith('# ')) {
                return <h3 key={li}>{renderInline(trimmed.slice(2))}</h3>;
              }
              if (/^[-*•]\s+/.test(trimmed)) {
                return (
                  <div key={li} className="st-ai-li">
                    <span className="st-ai-bullet">•</span>
                    <span>{renderInline(trimmed.replace(/^[-*•]\s+/, ''))}</span>
                  </div>
                );
              }
              if (/^\d+\.\s+/.test(trimmed)) {
                const m = /^(\d+\.)\s+(.*)$/.exec(trimmed);
                if (m) {
                  return (
                    <div key={li} className="st-ai-li">
                      <span className="st-ai-bullet cn-numeric">{m[1]}</span>
                      <span>{renderInline(m[2] ?? '')}</span>
                    </div>
                  );
                }
              }
              return <p key={li}>{renderInline(line)}</p>;
            })}
          </Fragment>
        );
      })}
    </div>
  );
}

/** LUCI 风格：回答上方轻量级「已检索本机记忆 / 打开瞬间」工具溯源轨迹。 */
function ToolTraceLines({
  evidence,
  isZh,
  onOpenLightbox,
}: {
  evidence: SrAiEvidence;
  isZh: boolean;
  onOpenLightbox?: (frames: SrFrameItem[], index: number) => void;
}) {
  if (evidence.frames.length === 0 && evidence.segments.length === 0) return null;
  const topFrames = evidence.frames.slice(0, 3);
  return (
    <div className="st-ai-trace">
      <div className="st-ai-trace__line">
        <History size={12} />
        <span>
          {isZh
            ? `已检索本机屏幕记忆（匹配 ${evidence.frames.length} 帧画面 · ${evidence.segments.length} 段动态）`
            : `Searched local memory (${evidence.frames.length} captures · ${evidence.segments.length} moments)`}
        </span>
      </div>
      {topFrames.length > 0 && (
        <div className="st-ai-trace__line">
          <ImageIcon size={12} />
          <span>{isZh ? '打开相关瞬间：' : 'Opened moments:'}</span>
          <div className="st-ai-trace__chips">
            {topFrames.map((f, idx) => (
              <button
                key={f.id}
                type="button"
                className="st-ai-cite-chip"
                onClick={() => onOpenLightbox?.(evidence.frames, idx)}
              >
                <span className="st-sensitive">{f.appName}</span>
                <span className="cn-numeric">· {fmtHm(f.tsMs)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** LUCI 风格：行内图文瞬间卡片（左 16:10 画面 + 左下深色胶囊，右画面原文摘录）+ 引用动态胶囊。 */
function EvidenceTray({
  evidence,
  isZh,
  onOpenLightbox,
  onJumpSegment,
}: {
  evidence: SrAiEvidence;
  isZh: boolean;
  onOpenLightbox?: (frames: SrFrameItem[], index: number) => void;
  onJumpSegment?: (seg: SrAiSegmentRef) => void;
}) {
  if (evidence.segments.length === 0 && evidence.frames.length === 0) return null;
  const heroFrame = evidence.frames[0] ?? null;
  const restFrames = evidence.frames.slice(1, 6);
  const heroQuote = heroFrame?.ocrText
    ? heroFrame.ocrText.replace(/\s+/g, ' ').trim().slice(0, 140)
    : heroFrame?.subwindowName || '';

  return (
    <div className="st-ai-evidence">
      {heroFrame && (
        <button
          type="button"
          className="st-ai-moment-card"
          onClick={() => onOpenLightbox?.(evidence.frames, 0)}
        >
          <span className="st-ai-moment-card__shot">
            <img
              src={assetUrl(heroFrame.relPath)}
              alt=""
              loading="lazy"
              decoding="async"
              className="st-sensitive"
            />
            <span className="st-ai-moment-card__badge cn-numeric">
              {heroFrame.appName} · {fmtHm(heroFrame.tsMs)}
            </span>
          </span>
          <span className="st-ai-moment-card__quote">
            <span className="st-ai-moment-card__qtext st-sensitive">
              {heroQuote ? `“${heroQuote}”` : heroFrame.appName}
            </span>
            <span className="st-ai-moment-card__meta cn-numeric">
              <Sparkles size={10} style={{ color: '#ff6b00' }} />
              <span>
                {isZh ? `画面摘录 · ${fmtHm(heroFrame.tsMs)}` : `On screen · ${fmtHm(heroFrame.tsMs)}`}
              </span>
            </span>
          </span>
        </button>
      )}

      {restFrames.length > 0 && (
        <div className="st-ai-ev-frames">
          <div className="st-ai-ev-thumbs">
            {restFrames.map((f, idx) => (
              <button
                key={f.id}
                type="button"
                className="st-ai-ev-thumb"
                title={`${fmtHm(f.tsMs)} · ${f.appName} — ${f.subwindowName}`}
                onClick={() => onOpenLightbox?.(evidence.frames, idx + 1)}
              >
                <img src={assetUrl(f.relPath)} alt="" loading="lazy" decoding="async" className="st-sensitive" />
                <span className="cn-numeric">{fmtHm(f.tsMs)}</span>
              </button>
            ))}
          </div>
        </div>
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

export function AiAssistantWorkspace({
  onOpenLightbox,
  onJumpSegment,
  onOpenAiSettings,
}: AiAssistantWorkspaceProps) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();
  const settings = useSettings();

  const [railOpen, setRailOpen] = useState(true);
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [scopeKind, setScopeKind] = useState<ScopeKind>('day');
  const [input, setInput] = useState('');
  const [attachedSegment, setAttachedSegment] = useState<SrAiSegmentRef | null>(null);
  const [attachedFrame, setAttachedFrame] = useState<SrFrameItem | null>(null);
  const [homeMode, setHomeMode] = useState<'inside' | 'agent'>('inside');
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [streaming, setStreaming] = useState<{
    convId: string;
    model: string;
    text: string;
    reasoning: string;
    evidence: SrAiEvidence;
  } | null>(null);
  const [expandedReasoning, setExpandedReasoning] = useState<Set<number>>(() => new Set());

  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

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

  const aiReady = chatModelLabel !== null;

  const { data: conversations = [] } = useQuery({
    queryKey: ['sr-ai-convs'],
    queryFn: () => screenRecord.aiConversations(),
  });

  const { data: mcpStatus } = useQuery({
    queryKey: ['mcp-status'],
    queryFn: () => system.mcpStatus(),
  });

  // 接管来自「动态」页的「问 AI」上下文跳转
  useEffect(() => {
    if (!st.pendingAskSegment) return;
    const seg = st.pendingAskSegment;
    st.setPendingAskSegment(null);
    setAttachedFrame(null);
    setAttachedSegment(seg);
    setScopeKind('day');
    setActiveConvId(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [st]);

  // 接管来自 LUCI 瞬间浏览器（FrameLightbox）的「✦ 问此瞬间」上下文跳转
  useEffect(() => {
    if (!st.pendingAskFrame) return;
    const f = st.pendingAskFrame;
    st.setPendingAskFrame(null);
    setAttachedSegment(null);
    setAttachedFrame(f);
    setScopeKind('day');
    setActiveConvId(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [st]);

  const { data: messages = [] } = useQuery({
    queryKey: ['sr-ai-msgs', activeConvId],
    queryFn: () => (activeConvId ? screenRecord.aiMessages(activeConvId) : Promise.resolve([])),
    enabled: activeConvId !== null,
  });

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, streaming?.text]);

  const quickPrompts = useMemo(
    () =>
      isZh
        ? [
            {
              title: '总结今天做了什么',
              desc: '按时间顺序梳理核心产出与关键节点',
              prompt: '帮我按时间顺序总结今天主要做了什么，列出核心产出与耗时最多的事项。',
            },
            {
              title: '生成站会日报',
              desc: '今日进展 / 明日计划 / 潜在阻塞 Markdown',
              prompt: '根据今天的屏幕记录，帮我写一份简洁的 Markdown 站会日报（今日亮点、完成项、进行中与阻塞）。',
            },
            {
              title: '分析分心诱因',
              desc: '找出最常打断心流的软件与时段',
              prompt: '分析一下我今天哪些时段最容易分心，最常被什么窗口或网站拉出专注状态，给 2 条具体建议。',
            },
            {
              title: '回顾刚看过的资料',
              desc: '整理浏览过的网页、文档与关键信息',
              prompt: '帮我梳理我今天浏览或阅读过的关键文档、网页与报错要点。',
            },
          ]
        : [
            {
              title: 'Summarize today',
              desc: 'Chronological breakdown of key work & output',
              prompt: 'Summarize what I worked on today in chronological order, highlighting major outputs and time spent.',
            },
            {
              title: 'Draft standup update',
              desc: 'Highlights, completed work, and blockers',
              prompt: 'Write a crisp Markdown standup update based on today’s screen memory (Highlights, Completed, Next, Blockers).',
            },
            {
              title: 'Diagnose distractions',
              desc: 'Find what pulled you out of deep focus',
              prompt: 'Analyze when I got distracted today and which apps or sites broke my focus most often.',
            },
            {
              title: 'Recall docs & links',
              desc: 'List key pages, files, and notes seen on screen',
              prompt: 'List the key pages, files, and technical notes I looked at today.',
            },
          ],
    [isZh],
  );

  const handleNewChat = () => {
    if (streaming) {
      void screenRecord.aiCancel(streaming.convId);
      setStreaming(null);
    }
    setActiveConvId(null);
    setAttachedSegment(null);
    setAttachedFrame(null);
    setInput('');
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleDeleteConv = async (id: string) => {
    try {
      await screenRecord.aiDeleteConversation(id);
      if (activeConvId === id) setActiveConvId(null);
      await qc.invalidateQueries({ queryKey: ['sr-ai-convs'] });
    } catch (err) {
      notify.error(err);
    }
  };

  const handleSend = useCallback(
    async (overridePrompt?: string) => {
      const text = (overridePrompt ?? input).trim();
      if (!text || streaming) return;
      if (!aiReady) {
        onOpenAiSettings?.();
        return;
      }

      let targetConvId = activeConvId;
      if (!targetConvId) {
        try {
          const created = await screenRecord.aiCreateConversation({
            title: text.slice(0, 28),
            scopeKind,
            scopeDayKey: attachedSegment?.dayKey ?? st.dayKey,
          });
          targetConvId = created.id;
          setActiveConvId(created.id);
          await qc.invalidateQueries({ queryKey: ['sr-ai-convs'] });
        } catch (err) {
          notify.error(err);
          return;
        }
      }

      const segIdToSend = attachedSegment?.id ?? null;
      const frameCtx = attachedFrame;
      const dayForSend = attachedSegment?.dayKey ?? st.dayKey;
      const contentForSend = frameCtx
        ? `[参考画面 ${fmtHm(frameCtx.tsMs)} · ${frameCtx.appName}${frameCtx.subwindowName ? ` · ${frameCtx.subwindowName}` : ''}]\n${
            frameCtx.ocrText.trim() ? `画面 OCR 节选：${frameCtx.ocrText.trim().slice(0, 600)}\n\n` : ''
          }${text}`
        : text;
      setInput('');
      setAttachedSegment(null);
      setAttachedFrame(null);
      setSkillsOpen(false);

      // 乐观展示刚发出的用户消息
      const optimisticUser: SrAiMessage = {
        id: -Date.now(),
        convId: targetConvId,
        role: 'user',
        content: text,
        reasoning: null,
        evidence: frameCtx ? { frames: [frameCtx], segments: [] } : { frames: [], segments: [] },
        attachedSegment: attachedSegment,
        modelLabel: null,
        createdAt: Date.now(),
      };
      qc.setQueryData<SrAiMessage[]>(['sr-ai-msgs', targetConvId], (prev = []) => [...prev, optimisticUser]);

      setStreaming({
        convId: targetConvId,
        model: chatModelLabel ?? '',
        text: '',
        reasoning: '',
        evidence: frameCtx ? { frames: [frameCtx], segments: [] } : { frames: [], segments: [] },
      });

      try {
        await screenRecord.aiSend(
          {
            convId: targetConvId,
            content: contentForSend,
            scopeKind,
            scopeDayKey: dayForSend,
            attachedSegmentId: segIdToSend,
          },
          (ev) => {
            if (ev.type === 'start') {
              setStreaming((prev) => (prev ? { ...prev, model: ev.model } : prev));
            } else if (ev.type === 'evidence') {
              setStreaming((prev) => (prev ? { ...prev, evidence: ev.evidence } : prev));
            } else if (ev.type === 'reasoning') {
              setStreaming((prev) => (prev ? { ...prev, reasoning: prev.reasoning + ev.text } : prev));
            } else if (ev.type === 'delta') {
              setStreaming((prev) => (prev ? { ...prev, text: prev.text + ev.text } : prev));
            } else if (ev.type === 'done') {
              setStreaming(null);
              void qc.invalidateQueries({ queryKey: ['sr-ai-msgs', targetConvId] });
              void qc.invalidateQueries({ queryKey: ['sr-ai-convs'] });
            } else if (ev.type === 'error') {
              setStreaming(null);
              notify.error(ev.message);
              void qc.invalidateQueries({ queryKey: ['sr-ai-msgs', targetConvId] });
            }
          },
        );
      } catch (err) {
        setStreaming(null);
        notify.error(err);
      }
    },
    [
      activeConvId,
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
    ],
  );

  const handleStop = () => {
    if (!streaming) return;
    void screenRecord.aiCancel(streaming.convId);
    setStreaming(null);
  };

  const toggleReasoning = (msgId: number) => {
    setExpandedReasoning((prev) => {
      const next = new Set(prev);
      if (next.has(msgId)) next.delete(msgId);
      else next.add(msgId);
      return next;
    });
  };

  const hasThread = messages.length > 0 || streaming !== null;

  return (
    <div className={`st-ai-shell${railOpen ? '' : ' is-rail-closed'}`}>
      {/* 左侧会话栏 */}
      <aside className="st-ai-rail">
        <div className="st-ai-rail__head">
          <button type="button" className="st-dy-primary-btn" style={{ flex: 1, justifyContent: 'center' }} onClick={handleNewChat}>
            <MessageSquarePlus size={14} />
            <span>{isZh ? '新对话' : 'New chat'}</span>
          </button>
          <button
            type="button"
            className="st-icon-btn"
            style={{ width: 30, height: 30 }}
            title={isZh ? '收起会话栏' : 'Collapse sidebar'}
            onClick={() => setRailOpen(false)}
          >
            <PanelLeft size={14} />
          </button>
        </div>

        <div className="st-ai-rail__list">
          {conversations.length === 0 ? (
            <div className="st-ai-rail__empty">
              {isZh ? '暂无历史对话' : 'No conversations yet'}
            </div>
          ) : (
            conversations.map((cv) => (
              <div
                key={cv.id}
                className={`st-ai-conv-item${activeConvId === cv.id ? ' is-on' : ''}`}
                onClick={() => {
                  if (streaming) handleStop();
                  setActiveConvId(cv.id);
                  if (cv.scopeKind === 'day' || cv.scopeKind === 'week' || cv.scopeKind === 'all') {
                    setScopeKind(cv.scopeKind);
                  }
                }}
              >
                <span className="st-ai-conv-title cn-truncate st-sensitive">{cv.title}</span>
                <button
                  type="button"
                  className="st-ai-conv-del"
                  aria-label={isZh ? '删除对话' : 'Delete conversation'}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleDeleteConv(cv.id);
                  }}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))
          )}
        </div>
      </aside>

      {/* 右侧对话主体 */}
      <div className="st-ai-main">
        {/* 顶栏（展开会话栏按钮 + 当前模型徽章） */}
        <div className="st-ai-topbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {!railOpen && (
              <button
                type="button"
                className="st-icon-btn"
                style={{ width: 28, height: 28 }}
                title={isZh ? '展开会话栏' : 'Open history'}
                onClick={() => setRailOpen(true)}
              >
                <PanelLeft size={14} />
              </button>
            )}
            <span className="st-ai-topbar__title">
              {activeConvId
                ? conversations.find((c) => c.id === activeConvId)?.title || (isZh ? 'AI 助手' : 'AI Assistant')
                : isZh
                  ? 'AI 助手'
                  : 'AI Assistant'}
            </span>
          </div>

          <button
            type="button"
            className="st-ai-model-pill"
            onClick={() => onOpenAiSettings?.()}
            title={isZh ? '前往 AI 设置切换对话模型' : 'Configure chat model'}
          >
            <Bot size={13} />
            <span className="cn-truncate">{chatModelLabel || (isZh ? '未配置模型 · 去设置' : 'Configure model')}</span>
            <Settings2 size={12} style={{ opacity: 0.65 }} />
          </button>
        </div>

        {/* 未配置 AI 提示横幅 */}
        {!aiReady && (
          <div className="st-ai-setup-banner">
            <div className="st-ai-setup-banner__text">
              <strong>{isZh ? '连接一个模型服务即可向你的屏幕记忆提问' : 'Connect a model service to chat with your screen memory'}</strong>
              <span>
                {isZh
                  ? '支持 OpenAI 兼容接口（DeepSeek / 通义 / Kimi / 硅基流动 / Ollama）与 Anthropic；密钥仅经本机 DPAPI 加密保存。'
                  : 'Supports OpenAI-compatible endpoints and Anthropic; keys are encrypted locally.'}
              </span>
            </div>
            <button type="button" className="st-dy-primary-btn" onClick={() => onOpenAiSettings?.()}>
              <Settings2 size={13} />
              <span>{isZh ? '前往 AI 设置' : 'AI Settings'}</span>
            </button>
          </div>
        )}

        {/* 对话内容区 / 空态首页 */}
        <div className="st-ai-thread">
          {!hasThread ? (
            <div className="st-ai-home">
              <div className="st-ai-home__badge">
                <Sparkles size={20} />
              </div>
              <h2>{isZh ? '你想了解刚才或哪一天的什么？' : 'What do you want to know?'}</h2>
              <p>
                {isZh
                  ? '基于本机屏幕记忆、Life 手记与 OCR 画面提供带溯源证据的回答，也支持外部 Agent 通过 MCP 直连。'
                  : 'Grounded in your local screen history, Life journal, and OCR frames—or query via MCP from your coding agent.'}
              </p>

              {/* LUCI 风格双模切换：「软件内提问 | 外部 Agent (MCP)」 */}
              <div className="st-ai-dual-switch" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={homeMode === 'inside'}
                  className={`st-ai-dual-btn${homeMode === 'inside' ? ' is-active' : ''}`}
                  onClick={() => setHomeMode('inside')}
                >
                  <Sparkles size={12} />
                  <span>{isZh ? '软件内提问' : 'Inside ClipFlow'}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={homeMode === 'agent'}
                  className={`st-ai-dual-btn${homeMode === 'agent' ? ' is-active' : ''}`}
                  onClick={() => setHomeMode('agent')}
                >
                  <Terminal size={12} />
                  <span>{isZh ? '你的外部 Agent (MCP)' : 'Your own agent (MCP)'}</span>
                </button>
              </div>

              {homeMode === 'inside' ? (
                <div className="st-ai-starters">
                  {quickPrompts.map((qp) => (
                    <button
                      key={qp.title}
                      type="button"
                      className="st-ai-starter"
                      onClick={() => void handleSend(qp.prompt)}
                    >
                      <strong>{qp.title}</strong>
                      <span>{qp.desc}</span>
                    </button>
                  ))}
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
                        ● MCP(clipflow · search_screen_memory / read_life_journal)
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
                      <span>{isZh ? '打开 Life 纯文本目录' : 'Open Life Folder'}</span>
                    </button>
                    <button
                      type="button"
                      className="st-pill-btn"
                      onClick={() => st.navigate('life')}
                    >
                      <BookOpen size={12} />
                      <span>{isZh ? '查看 Life 手记' : 'Open Life'}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="st-ai-msgs">
              {messages.map((msg) => {
                if (msg.role === 'user') {
                  return (
                    <div key={msg.id} className="st-ai-msg is-user">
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
                        <div className="st-ai-user-text">{msg.content}</div>
                      </div>
                    </div>
                  );
                }

                const isReasonOpen = expandedReasoning.has(msg.id);
                return (
                  <div key={msg.id} className="st-ai-msg is-assistant">
                    <div className="st-ai-avatar">
                      <Sparkles size={13} />
                    </div>
                    <div className="st-ai-asst-col">
                      <ToolTraceLines
                        evidence={msg.evidence}
                        isZh={isZh}
                        onOpenLightbox={onOpenLightbox}
                      />

                      {msg.reasoning && (
                        <div className="st-ai-reason">
                          <button
                            type="button"
                            className="st-ai-reason__btn"
                            onClick={() => toggleReasoning(msg.id)}
                          >
                            {isReasonOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                            <span>{isZh ? '思考过程' : 'Reasoning'}</span>
                          </button>
                          {isReasonOpen && <pre className="st-ai-reason__body">{msg.reasoning}</pre>}
                        </div>
                      )}

                      <SimpleMarkdown text={msg.content} />

                      <EvidenceTray
                        evidence={msg.evidence}
                        isZh={isZh}
                        onOpenLightbox={onOpenLightbox}
                        onJumpSegment={onJumpSegment}
                      />

                      <div className="st-ai-msg-foot">
                        {msg.modelLabel && <span className="st-ai-msg-model">{msg.modelLabel}</span>}
                        <button
                          type="button"
                          className="st-dy-link-btn"
                          onClick={() =>
                            void clipboard
                              .copyText(msg.content)
                              .then(() => notify.success(isZh ? '已复制回答' : 'Copied'))
                          }
                        >
                          <Copy size={11} />
                          <span>{isZh ? '复制' : 'Copy'}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}

              {/* 正在流式输出的回复 */}
              {streaming && (
                <div className="st-ai-msg is-assistant">
                  <div className="st-ai-avatar is-live">
                    <Loader2 size={13} className="st-dy-spin" />
                  </div>
                  <div className="st-ai-asst-col">
                    <ToolTraceLines
                      evidence={streaming.evidence}
                      isZh={isZh}
                      onOpenLightbox={onOpenLightbox}
                    />
                    {streaming.reasoning && (
                      <div className="st-ai-reason">
                        <div className="st-ai-reason__btn">
                          <Loader2 size={11} className="st-dy-spin" />
                          <span>{isZh ? '正在思考…' : 'Thinking…'}</span>
                        </div>
                        <pre className="st-ai-reason__body">{streaming.reasoning}</pre>
                      </div>
                    )}
                    {streaming.text ? (
                      <SimpleMarkdown text={streaming.text} />
                    ) : (
                      <p className="st-ai-thinking-hint">
                        {isZh ? '正在检索本机屏幕记忆并组织回答…' : 'Retrieving screen memory and drafting answer…'}
                      </p>
                    )}
                    <EvidenceTray
                      evidence={streaming.evidence}
                      isZh={isZh}
                      onOpenLightbox={onOpenLightbox}
                      onJumpSegment={onJumpSegment}
                    />
                  </div>
                </div>
              )}

              <div ref={bottomRef} />
            </div>
          )}
        </div>

        {/* 底部输入框 */}
        <div className="st-ai-composer-wrap">
          <div className="st-ai-composer">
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
                <img
                  src={assetUrl(attachedFrame.relPath)}
                  alt=""
                  className="st-sensitive"
                  style={{ width: 32, height: 20, objectFit: 'cover', borderRadius: 4, flex: 'none' }}
                />
                <span className="cn-numeric">{fmtHm(attachedFrame.tsMs)}</span>
                <strong className="cn-truncate st-sensitive">
                  {attachedFrame.appName}
                  {attachedFrame.subwindowName ? ` · ${attachedFrame.subwindowName}` : ''}
                </strong>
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
              aria-label={isZh ? '向屏幕记忆 AI 助手提问' : 'Ask Screen Memory AI Assistant'}
              placeholder={
                attachedFrame
                  ? isZh
                    ? `针对 ${fmtHm(attachedFrame.tsMs)} 的这个画面提问…（Enter 发送）`
                    : `Ask about the ${fmtHm(attachedFrame.tsMs)} moment…`
                  : attachedSegment
                    ? isZh
                      ? '针对这段动态提问…（Enter 发送，Shift+Enter 换行）'
                      : 'Ask about this segment… (Enter to send)'
                    : isZh
                      ? '问任何关于屏幕记忆与 Life 手记的问题…（Enter 发送）'
                      : 'Ask anything about your screen memory & Life folder…'
              }
              onChange={(e) => setInput(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && skillsOpen) {
                  e.preventDefault();
                  setSkillsOpen(false);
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
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', position: 'relative' }}>
                <button
                  type="button"
                  aria-expanded={skillsOpen}
                  aria-haspopup="menu"
                  className={`st-ai-scope-chip${skillsOpen ? ' is-on' : ''}`}
                  onClick={() => setSkillsOpen((v) => !v)}
                  title={isZh ? 'LUCI 快捷记忆技能' : 'Quick memory skills'}
                >
                  <Slash size={11} />
                  <span>{isZh ? '技能' : 'Skills'}</span>
                </button>

                {skillsOpen && (
                  <div
                    className="st-ai-skills-pop"
                    role="menu"
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        setSkillsOpen(false);
                      }
                    }}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="st-ai-skill-item"
                      onClick={() => {
                        setSkillsOpen(false);
                        void screenRecord
                          .lifeGenerate(st.dayKey)
                          .then(() => {
                            void qc.invalidateQueries({ queryKey: ['sr-life-overview'] });
                            notify.success(isZh ? '已生成手记并写入 Life 文件夹' : 'Journal saved to Life folder');
                            st.navigate('life');
                          })
                          .catch(notify.error);
                      }}
                    >
                      <BookOpen size={13} style={{ color: '#f59e0b' }} />
                      <div>
                        <strong>{isZh ? '整理今日手记并写入 Life' : 'Distill day into Life folder'}</strong>
                        <span>{isZh ? '自动归纳为本机纯文本 daily/*.md' : 'Write plain Markdown daily/*.md'}</span>
                      </div>
                    </button>
                    {quickPrompts.map((qp) => (
                      <button
                        key={qp.title}
                        type="button"
                        role="menuitem"
                        className="st-ai-skill-item"
                        onClick={() => {
                          setSkillsOpen(false);
                          void handleSend(qp.prompt);
                        }}
                      >
                        <Sparkles size={13} style={{ color: 'var(--st-flow)' }} />
                        <div>
                          <strong>{qp.title}</strong>
                          <span>{qp.desc}</span>
                        </div>
                      </button>
                    ))}
                  </div>
                )}

                <div className="st-ai-scopes" role="group" aria-label={isZh ? '检索范围' : 'Memory scope'}>
                  {(
                    [
                      { id: 'day', label: isZh ? `当天 (${st.dayKey.slice(5)})` : `Day (${st.dayKey.slice(5)})` },
                      { id: 'week', label: isZh ? '近 7 天' : 'Last 7d' },
                      { id: 'all', label: isZh ? '全部记忆' : 'All' },
                    ] as { id: ScopeKind; label: string }[]
                  ).map((sc) => (
                    <button
                      key={sc.id}
                      type="button"
                      aria-pressed={scopeKind === sc.id}
                      className={`st-ai-scope-chip${scopeKind === sc.id ? ' is-on' : ''}`}
                      onClick={() => setScopeKind(sc.id)}
                    >
                      {sc.label}
                    </button>
                  ))}
                </div>
              </div>

              {streaming ? (
                <button type="button" className="st-dy-primary-btn is-stop" onClick={handleStop}>
                  <Square size={11} fill="currentColor" />
                  <span>{isZh ? '停止' : 'Stop'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="st-dy-primary-btn"
                  disabled={!input.trim()}
                  onClick={() => void handleSend()}
                >
                  <Send size={12} />
                  <span>{isZh ? '发送' : 'Send'}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
