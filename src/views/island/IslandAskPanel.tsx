// 脱离式悬浮快捷胶囊：快捷 AI 问答 · 离线即时速算 · 双栏即时翻译（参考 Nusa Ask / Quick Math / Translate）。
// 直接复用 ClipFlow 现有的 ai.chat 流式通道、translate.text（默认 B 站翻译）与安全本地数学解析器。

import './styles/panel-ask.css';

import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowLeftRight,
  Check,
  ChevronDown,
  Copy,
  FileText,
  History,
  Image as ImageIcon,
  MapPin,
  RotateCcw,
  Sparkles,
  Star,
  StickyNote,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { capture } from '@/lib/ipc/capture';
import { ai, translate } from '@/lib/ipc/ocrTranslateAi';
import { screenRecord } from '@/lib/ipc/screenRecord';
import { notes } from '@/lib/ipc/workspace';
import { srThumbUrl } from '@/lib/platform';
import { useSettings } from '@/lib/settings';
import type { AskMemoryReply, ChatEvent, ChatImage, RecallStreamEvent, SrFrameItem } from '@/lib/types';
import {
  MemoryRecallStage,
  type MemoryRecallAction,
  type MemoryRecallItem,
  type MemoryRecallLiveProgress,
  type MemoryRecallStatusBanner,
} from '@/ui/MemoryRecallStage';
import { formatRecallDateLabel } from '@/ui/memoryRecallModel';
import { ThoughtMatrix } from '@/ui/ThoughtMatrix';

import { evalQuickMath } from './islandData';

function fmtIslandClock(tsMs: number): string {
  const d = new Date(tsMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function toIslandRecallItem(
  f: SrFrameItem,
  privacyBlur: boolean,
  nowMs: number,
  isZh: boolean,
  matchClue?: string,
): MemoryRecallItem {
  if (privacyBlur) {
    return {
      id: String(f.id),
      thumbUrl: undefined,
      title: isZh ? '防窥保护中' : 'Privacy Protected',
      subtitle: undefined,
      timeLabel: fmtIslandClock(f.tsMs),
      dateLabel: formatRecallDateLabel(f.tsMs, nowMs, isZh),
      starred: Boolean(f.starred),
    };
  }
  return {
    id: String(f.id),
    thumbUrl: srThumbUrl(f.id, f.fileRev, f.relPath),
    title: f.appName,
    subtitle: f.subwindowName || f.domain || undefined,
    timeLabel: fmtIslandClock(f.tsMs),
    dateLabel: formatRecallDateLabel(f.tsMs, nowMs, isZh),
    matchClue,
    starred: Boolean(f.starred),
  };
}

export type AskOverlayMode = 'ask' | 'translate';

export interface AskAttachedFile {
  path: string;
  name: string;
  isImage: boolean;
}

const LANG_OPTIONS = [
  { value: 'zh', labelKey: 'island.langZh' },
  { value: 'en', labelKey: 'island.langEn' },
  { value: 'ja', labelKey: 'island.langJa' },
] as const;

/** Apple 风格轻量语言切换药丸（替换生硬的 Windows 原生 <select> 下拉框） */
function LangPill({
  value,
  includeAuto,
  label,
  onChange,
}: {
  value: string;
  includeAuto?: boolean;
  label: string;
  onChange: (val: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const opts = includeAuto
    ? [{ value: 'auto', labelKey: 'island.langAuto' }, ...LANG_OPTIONS]
    : [...LANG_OPTIONS];
  const cur = opts.find((o) => o.value === value) ?? opts[0]!;
  return (
    <div className="isl-tr__lpill-wrap">
      <button
        type="button"
        className={`isl-tr__lpill${open ? ' is-open' : ''}`}
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{t(cur.labelKey)}</span>
        <ChevronDown size={11} strokeWidth={2.4} />
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            className="isl-tr__lmenu"
            role="menu"
            initial={{ opacity: 0, y: -4, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.96 }}
            transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
          >
            {opts.map((o) => (
              <button
                key={o.value}
                type="button"
                role="menuitemradio"
                aria-checked={o.value === value}
                className={o.value === value ? 'is-active' : ''}
                onClick={() => {
                  onChange(o.value);
                  setOpen(false);
                }}
              >
                <span>{t(o.labelKey)}</span>
                {o.value === value && <Check size={10} strokeWidth={2.8} />}
              </button>
            ))}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** 灵动双眸 / 思考六瓣花旋转徽章（空闲眨眼、思考融合旋转、完成轻微笑） */
function AskOrb({ thinking, done }: { thinking: boolean; done: boolean }) {
  return (
    <span className={`isl-orb${thinking ? ' is-thinking' : ''}${done ? ' is-done' : ''}`} aria-hidden="true">
      {thinking ? (
        <span className="isl-orb__spin">
          {Array.from({ length: 6 }, (_, i) => (
            <i key={i} style={{ '--i': i } as React.CSSProperties} />
          ))}
        </span>
      ) : done ? (
        <span className="isl-orb__smile">
          <svg width="26" height="16" viewBox="0 0 26 16" fill="none">
            <path d="M4 10Q7.5 4.5 11 10" stroke="#fff" strokeWidth="2.1" strokeLinecap="round" />
            <path d="M15 10Q18.5 4.5 22 10" stroke="#fff" strokeWidth="2.1" strokeLinecap="round" />
          </svg>
        </span>
      ) : (
        <span className="isl-orb__eyes">
          <i />
          <i />
        </span>
      )}
    </span>
  );
}

/** 紫→蓝→冰白流光逐句文字：最新到达的尾部字符带彩色扫光，稳定后自然过渡成纯白 */
function ShimmerStreamText({ text, streaming }: { text: string; streaming: boolean }) {
  if (!streaming || text.length === 0) {
    return <>{text}</>;
  }
  const tailLen = Math.min(18, text.length);
  const head = text.slice(0, text.length - tailLen);
  const tail = text.slice(text.length - tailLen);
  return (
    <>
      {head}
      <span className="isl-ask__stream-tail">{tail}</span>
    </>
  );
}

export function IslandAskPanel({
  mode,
  attachedFile,
  onClearAttachment,
  onModeChange,
  onBusyChange,
  onHeightChange,
  onClose,
}: {
  mode: AskOverlayMode;
  attachedFile?: AskAttachedFile | null;
  onClearAttachment?: () => void;
  onModeChange: (m: AskOverlayMode) => void;
  onBusyChange: (busy: boolean) => void;
  onHeightChange: (h: number) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const appSettings = useSettings();
  const privacyBlur = Boolean(appSettings?.screenRecord?.privacyBlur);

  // Ask / Quick Math / Screen Memory Recall 状态
  const [query, setQuery] = useState('');
  const [memoryScope, setMemoryScope] = useState(false);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [memoryReply, setMemoryReply] = useState<AskMemoryReply | null>(null);
  const [memoryLive, setMemoryLive] = useState<MemoryRecallLiveProgress | null>(null);
  const [memoryClues, setMemoryClues] = useState<Record<string, string>>({});
  const [memoryRunSeq, setMemoryRunSeq] = useState(0);
  const [memoryBanner, setMemoryBanner] = useState<MemoryRecallStatusBanner | null>(null);
  const memorySeqRef = useRef(0);
  const memoryRunIdRef = useRef<string | null>(null);
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [reasoning, setReasoning] = useState('');
  const [thoughtStartedAt, setThoughtStartedAt] = useState<number | null>(null);
  const [thoughtMs, setThoughtMs] = useState<number | null>(null);
  const [modelName, setModelName] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [copied, setCopied] = useState(false);
  const chatIdRef = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const ansWrapRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);

  // Translate 状态
  const [trSource, setTrSource] = useState('');
  const [trTarget, setTrTarget] = useState('');
  const [trFrom, setTrFrom] = useState<string>('auto');
  const [trTo, setTrTo] = useState<string>('zh');
  const [trProvider, setTrProvider] = useState('');
  const [trBusy, setTrBusy] = useState(false);
  const [trError, setTrError] = useState<string | null>(null);
  const [trCopied, setTrCopied] = useState(false);
  const trInputRef = useRef<HTMLTextAreaElement>(null);
  const trSeqRef = useRef(0);
  const trDebounceRef = useRef<number | null>(null);
  const trLastKeyRef = useRef('');

  const math = useMemo(() => evalQuickMath(query), [query]);

  useEffect(() => {
    onBusyChange(streaming || trBusy || memoryBusy);
  }, [streaming, trBusy, memoryBusy, onBusyChange]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      if (mode === 'ask') inputRef.current?.focus();
      else trInputRef.current?.focus();
    }, 55);
    return () => window.clearTimeout(id);
  }, [mode]);

  useEffect(() => {
    return () => {
      if (chatIdRef.current) {
        void ai.cancel(chatIdRef.current).catch(() => undefined);
      }
      if (memoryRunIdRef.current) {
        const rid = memoryRunIdRef.current;
        memoryRunIdRef.current = null;
        void screenRecord.askMemoryCancel(rid).catch(() => undefined);
      }
      if (trDebounceRef.current !== null) {
        window.clearTimeout(trDebounceRef.current);
      }
      onBusyChange(false);
    };
  }, [onBusyChange]);

  // 流式回复期间智能贴底滚动（用户向上回看历史段落时自动让出控制权）
  useEffect(() => {
    if (!streaming || !autoScrollRef.current) return;
    const el = ansWrapRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [answer, streaming]);

  // 动态测量 Ask 卡片真实渲染高度（输入条 54px → 随气泡与回答流式弹簧撑高，最高 368px）
  useLayoutEffect(() => {
    if (mode === 'translate') {
      onHeightChange(268);
      return;
    }
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => {
      const cap = memoryScope ? 424 : 368;
      const h = Math.max(54, Math.min(cap, Math.ceil(el.scrollHeight)));
      onHeightChange(h);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [mode, memoryScope, memoryBusy, memoryReply, memoryLive, memoryBanner, question, answer, reasoning, errorMsg, streaming, onHeightChange]);

  const cancelChat = useCallback(() => {
    if (chatIdRef.current) {
      void ai.cancel(chatIdRef.current).catch(() => undefined);
      chatIdRef.current = null;
    }
    setStreaming(false);
  }, []);

  const flashCopied = (which: 'ask' | 'tr') => {
    if (which === 'ask') {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } else {
      setTrCopied(true);
      window.setTimeout(() => setTrCopied(false), 1200);
    }
  };

  const handleAskSubmit = () => {
    const clean = query.trim();
    if (!clean && !attachedFile) return;
    if (memoryScope && !attachedFile) {
      cancelChat();
      if (memoryRunIdRef.current) {
        void screenRecord.askMemoryCancel(memoryRunIdRef.current).catch(() => undefined);
      }
      const seq = (memorySeqRef.current += 1);
      const runId = `isl-${Date.now()}-${seq}`;
      memoryRunIdRef.current = runId;
      const nowMs = Date.now();
      const blur = privacyBlur;

      setMemoryRunSeq(seq);
      setMemoryBanner(null);
      setMemoryReply(null);
      setMemoryClues({});
      setMemoryLive({
        scannedCount: 0,
        totalCount: 0,
        reelFrames: [],
        discoveredMatches: [],
        clueMap: {},
      });
      setMemoryBusy(true);
      setQuestion(clean);
      setAnswer('');
      setErrorMsg(null);

      const seenReel = new Set<string>();
      const reelBuf: MemoryRecallItem[] = [];
      const seenDiscovered = new Set<string>();
      const discoveredBuf: MemoryRecallItem[] = [];
      const clueBuf: Record<string, string> = {};

      void screenRecord
        .askMemoryStream({ runId, question: clean, dayKey: null }, (ev: RecallStreamEvent) => {
          if (memorySeqRef.current !== seq) return;
          if (ev.type === 'init') {
            setMemoryLive((prev) => ({
              ...(prev ?? {
                scannedCount: 0,
                totalCount: ev.totalFrames,
                reelFrames: [],
                discoveredMatches: [],
                clueMap: {},
              }),
              totalCount: ev.totalFrames,
              sliceTotal: ev.sliceTotal,
            }));
          } else if (ev.type === 'batch') {
            for (const f of ev.probeFrames) {
              const id = String(f.id);
              if (!seenReel.has(id)) {
                seenReel.add(id);
                reelBuf.push(toIslandRecallItem(f, blur, nowMs, isZh));
              }
            }
            for (const hit of ev.newMatches) {
              const id = String(hit.frame.id);
              if (!blur) clueBuf[id] = hit.clue;
              if (!seenDiscovered.has(id)) {
                seenDiscovered.add(id);
                discoveredBuf.push(toIslandRecallItem(hit.frame, blur, nowMs, isZh, blur ? undefined : hit.clue));
              }
              if (!seenReel.has(id)) {
                seenReel.add(id);
                reelBuf.push(toIslandRecallItem(hit.frame, blur, nowMs, isZh, blur ? undefined : hit.clue));
              }
            }
            setMemoryLive({
              sliceLabel: ev.sliceLabel,
              sliceIndex: ev.sliceIndex + 1,
              sliceTotal: ev.sliceTotal,
              scannedCount: ev.scannedFrames,
              totalCount: ev.totalFrames,
              reelFrames: [...reelBuf],
              discoveredMatches: [...discoveredBuf],
              clueMap: { ...clueBuf },
            });
          } else if (ev.type === 'done') {
            const mergedClues = blur ? {} : { ...clueBuf, ...ev.matchClues };
            setMemoryClues(mergedClues);
            setMemoryReply(ev.reply);
            setMemoryLive((prev) =>
              prev
                ? {
                    ...prev,
                    scannedCount: ev.reply.totalFrames ?? prev.totalCount,
                    totalCount: ev.reply.totalFrames ?? prev.totalCount,
                    clueMap: mergedClues,
                  }
                : prev,
            );
            setMemoryBusy(false);
          }
        })
        .catch((err: unknown) => {
          if (memorySeqRef.current !== seq) return;
          setErrorMsg(err instanceof Error ? err.message : String(err));
          setMemoryBusy(false);
        });
      return;
    }
    if (math && !attachedFile) {
      void capture.writeText(math.copyText).catch(() => undefined);
      flashCopied('ask');
      return;
    }
    cancelChat();
    autoScrollRef.current = true;
    const id = `isl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    chatIdRef.current = id;
    const promptText =
      clean ||
      (attachedFile?.isImage
        ? t('island.askAnalyzeImage')
        : t('island.askAnalyzeFile', { name: attachedFile?.name ?? '' }));
    const content =
      attachedFile && !attachedFile.isImage
        ? `${promptText}\n[${attachedFile.name}: ${attachedFile.path}]`
        : promptText;
    const images: ChatImage[] | undefined =
      attachedFile?.isImage ? [{ kind: 'file', path: attachedFile.path }] : undefined;

    const started = Date.now();
    setQuestion(attachedFile ? `${attachedFile.name} · ${promptText}` : promptText);
    setQuery('');
    onClearAttachment?.();
    setAnswer('');
    setReasoning('');
    setThoughtStartedAt(started);
    setThoughtMs(null);
    setErrorMsg(null);
    setModelName('');
    setStreaming(true);

    void ai
      .chat({ id, messages: [{ role: 'user', content, images }] }, (ev: ChatEvent) => {
        if (chatIdRef.current !== id) return;
        if (ev.type === 'start') {
          setModelName(ev.model);
        } else if (ev.type === 'reasoning') {
          setReasoning((prev) => prev + ev.text);
        } else if (ev.type === 'delta') {
          setThoughtMs((prev) => prev ?? Math.max(800, Date.now() - started));
          setAnswer((prev) => prev + ev.text);
        } else if (ev.type === 'done') {
          setThoughtMs((prev) => prev ?? Math.max(800, Date.now() - started));
          setStreaming(false);
        } else if (ev.type === 'error') {
          setErrorMsg(ev.message);
          setStreaming(false);
        }
      })
      .catch((err: unknown) => {
        if (chatIdRef.current !== id) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
        setStreaming(false);
      });
  };

  const resetAsk = () => {
    cancelChat();
    memorySeqRef.current += 1;
    if (memoryRunIdRef.current) {
      const rid = memoryRunIdRef.current;
      memoryRunIdRef.current = null;
      void screenRecord.askMemoryCancel(rid).catch(() => undefined);
    }
    setMemoryBusy(false);
    setMemoryReply(null);
    setMemoryLive(null);
    setMemoryClues({});
    setMemoryBanner(null);
    setQuestion('');
    setAnswer('');
    setReasoning('');
    setThoughtStartedAt(null);
    setThoughtMs(null);
    setErrorMsg(null);
    setModelName('');
    setQuery('');
    window.setTimeout(() => inputRef.current?.focus(), 30);
  };

  const memoryMatchedItems = useMemo(() => {
    const nowMs = Date.now();
    return (memoryReply?.matchedFrames ?? []).map((f) =>
      toIslandRecallItem(f, privacyBlur, nowMs, isZh, privacyBlur ? undefined : memoryClues[String(f.id)]),
    );
  }, [isZh, memoryClues, memoryReply?.matchedFrames, privacyBlur]);
  const memoryAmbientItems = useMemo(() => {
    const nowMs = Date.now();
    return (memoryReply?.ambientFrames ?? []).map((f) =>
      toIslandRecallItem(f, privacyBlur, nowMs, isZh),
    );
  }, [isZh, memoryReply?.ambientFrames, privacyBlur]);

  const memoryActions = useMemo<MemoryRecallAction[]>(() => {
    const matched = memoryReply?.matchedFrames ?? [];
    if (matched.length === 0) return [];
    const heroSlice = matched.slice(0, 4);
    return [
      {
        id: 'open-frames',
        label: isZh ? '在时间线查看' : 'Timeline',
        icon: MapPin,
        primary: true,
        onClick: () => {
          void screenRecord.openWindow('frames').catch(() => undefined);
          onClose();
        },
      },
      {
        id: 'copy-ocr',
        label: isZh ? '复制文字' : 'Copy OCR',
        icon: Copy,
        onClick: () => {
          const text = heroSlice
            .map((f) => `[${fmtIslandClock(f.tsMs)} ${f.appName}]\n${(f.ocrText || f.subwindowName || '').trim()}`)
            .filter(Boolean)
            .join('\n\n');
          if (!text.trim()) return;
          void capture
            .writeText(text)
            .then(() => {
              setMemoryBanner({
                message: isZh ? `已复制 ${heroSlice.length} 帧文字` : `Copied ${heroSlice.length} frame texts`,
                meta: isZh ? '可直接粘贴' : 'Ready to paste',
              });
            })
            .catch(() => undefined);
        },
      },
      {
        id: 'star',
        label: isZh ? '收藏' : 'Star',
        icon: Star,
        onClick: () => {
          const toStar = heroSlice.filter((f) => !f.starred);
          if (toStar.length === 0) {
            setMemoryBanner({
              message: isZh ? '已在收藏夹中' : 'Already starred',
            });
            return;
          }
          void Promise.all(toStar.map((f) => screenRecord.toggleFrameStar(f.id, true)))
            .then(() => {
              const idSet = new Set(toStar.map((f) => f.id));
              setMemoryReply((prev) =>
                prev
                  ? {
                      ...prev,
                      matchedFrames: prev.matchedFrames.map((f) =>
                        idSet.has(f.id) ? { ...f, starred: true } : f,
                      ),
                    }
                  : prev,
              );
              setMemoryBanner({
                message: isZh ? `已收藏 ${toStar.length} 帧画面` : `Starred ${toStar.length} frames`,
                meta: isZh ? '豁免自动清理' : 'Exempt from cleanup',
                undoLabel: isZh ? '撤销' : 'Undo',
                onUndo: () => {
                  void Promise.all(toStar.map((f) => screenRecord.toggleFrameStar(f.id, false)))
                    .then(() => {
                      setMemoryReply((prev) =>
                        prev
                          ? {
                              ...prev,
                              matchedFrames: prev.matchedFrames.map((f) =>
                                idSet.has(f.id) ? { ...f, starred: false } : f,
                              ),
                            }
                          : prev,
                      );
                      setMemoryBanner(null);
                    })
                    .catch(() => undefined);
                },
              });
            })
            .catch(() => undefined);
        },
      },
      {
        id: 'note',
        label: isZh ? '记便签' : 'Note',
        icon: StickyNote,
        onClick: () => {
          const body = heroSlice
            .map(
              (f) =>
                `- ${fmtIslandClock(f.tsMs)} **${f.appName}** ${f.subwindowName ? `· ${f.subwindowName}` : ''}`,
            )
            .join('\n');
          void notes
            .quickCreate({
              title: (question || query).trim().slice(0, 28) || (isZh ? '屏幕记忆' : 'Screen Recall'),
              body,
              openWindow: false,
            })
            .then(() => {
              setMemoryBanner({
                message: isZh ? '已存为便签' : 'Saved to Notes',
                meta: isZh ? `${heroSlice.length} 帧摘录` : `${heroSlice.length} frames`,
              });
            })
            .catch(() => undefined);
        },
      },
    ];
  }, [isZh, memoryReply?.matchedFrames, onClose, query, question]);

  const runTranslate = useCallback(
    (sourceText: string, fromLang: string, toLang: string) => {
      if (trDebounceRef.current !== null) {
        window.clearTimeout(trDebounceRef.current);
        trDebounceRef.current = null;
      }
      const clean = sourceText.trim();
      if (!clean) {
        trLastKeyRef.current = '';
        setTrTarget('');
        setTrError(null);
        setTrBusy(false);
        return;
      }
      const key = `${fromLang}|${toLang}|${clean}`;
      trLastKeyRef.current = key;
      const seq = (trSeqRef.current += 1);
      setTrBusy(true);
      setTrError(null);
      void translate
        .text({ text: clean, from: fromLang === 'auto' ? null : fromLang, to: toLang })
        .then((res) => {
          if (trSeqRef.current !== seq) return;
          setTrTarget(res.text);
          setTrProvider(res.provider);
          setTrBusy(false);
        })
        .catch((err: unknown) => {
          if (trSeqRef.current !== seq) return;
          setTrError(err instanceof Error ? err.message : String(err));
          setTrBusy(false);
        });
    },
    [],
  );

  // 翻译模式 520ms 防抖实时自动直译，免去每次手动敲回车
  useEffect(() => {
    if (mode !== 'translate') return;
    const clean = trSource.trim();
    if (!clean) {
      trLastKeyRef.current = '';
      setTrTarget('');
      setTrError(null);
      setTrBusy(false);
      return;
    }
    const key = `${trFrom}|${trTo}|${clean}`;
    if (trLastKeyRef.current === key) return;
    if (trDebounceRef.current !== null) window.clearTimeout(trDebounceRef.current);
    trDebounceRef.current = window.setTimeout(() => {
      trDebounceRef.current = null;
      runTranslate(clean, trFrom, trTo);
    }, 520);
    return () => {
      if (trDebounceRef.current !== null) {
        window.clearTimeout(trDebounceRef.current);
        trDebounceRef.current = null;
      }
    };
  }, [mode, trSource, trFrom, trTo, runTranslate]);

  // 智能调整目标语言：输入纯中文自动翻英文，输入外文默认翻中文
  const handleSourceChange = (val: string) => {
    setTrSource(val);
    if (trFrom === 'auto' && val.trim().length > 0) {
      const hasHan = /[\u4e00-\u9fff]/.test(val);
      const nextTo = hasHan ? 'en' : 'zh';
      if (nextTo !== trTo) setTrTo(nextTo);
    }
  };

  const switchToTranslate = () => {
    const clean = query.trim();
    if (clean) {
      const hasHan = /[\u4e00-\u9fff]/.test(clean);
      const nextTo = trFrom === 'auto' ? (hasHan ? 'en' : 'zh') : trTo;
      setTrSource(clean);
      if (nextTo !== trTo) setTrTo(nextTo);
      setQuery('');
      onModeChange('translate');
      runTranslate(clean, trFrom, nextTo);
      return;
    }
    onModeChange('translate');
  };

  const swapLangs = () => {
    const nextFrom = trTo;
    const nextTo = trFrom === 'auto' ? (trTo === 'zh' ? 'en' : 'zh') : trFrom;
    setTrFrom(nextFrom);
    setTrTo(nextTo);
    if (trTarget.trim()) {
      setTrSource(trTarget);
      runTranslate(trTarget, nextFrom, nextTo);
    }
  };

  if (mode === 'translate') {
    return (
      <div className="isl-tr" onClick={(e) => e.stopPropagation()}>
        <div className="isl-tr__top">
          <AskOrb thinking={trBusy} done={!trBusy && Boolean(trTarget)} />
          <span className="isl-tr__title">{t('island.actTranslate')}</span>
          <div className="isl-tr__top-acts">
            <button
              type="button"
              className="isl-ask__mode-btn is-active"
              title={t('island.askBackAi')}
              onClick={() => onModeChange('ask')}
            >
              <Sparkles size={11} strokeWidth={2.2} />
              <span>AI</span>
            </button>
            <button type="button" className="isl-ask__close" aria-label={t('island.close')} onClick={onClose}>
              <X size={13} strokeWidth={2.3} />
            </button>
          </div>
        </div>

        <div className="isl-tr__langs">
          <LangPill
            value={trFrom}
            includeAuto
            label={t('island.langFrom')}
            onChange={(val) => {
              setTrFrom(val);
              if (trSource.trim()) runTranslate(trSource, val, trTo);
            }}
          />

          <button type="button" className="isl-tr__swap" aria-label={t('island.langSwap')} onClick={swapLangs}>
            <ArrowLeftRight size={12} strokeWidth={2.2} />
          </button>

          <LangPill
            value={trTo}
            label={t('island.langTo')}
            onChange={(val) => {
              setTrTo(val);
              if (trSource.trim()) runTranslate(trSource, trFrom, val);
            }}
          />
        </div>

        <div className="isl-tr__panes">
          <div className="isl-tr__box">
            <textarea
              ref={trInputRef}
              className="isl-tr__ta"
              placeholder={t('island.trPlaceholder')}
              value={trSource}
              maxLength={800}
              onChange={(e) => handleSourceChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Escape') {
                  e.preventDefault();
                  onClose();
                } else if (e.key === 'Tab' && !e.shiftKey && !trSource.trim()) {
                  e.preventDefault();
                  onModeChange('ask');
                } else if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  runTranslate(trSource, trFrom, trTo);
                }
              }}
            />
            <span className="isl-tr__count cn-numeric">{trSource.length} / 800</span>
            {trSource.length > 0 && (
              <button
                type="button"
                className="isl-tr__clear"
                aria-label={t('island.close')}
                onClick={() => {
                  setTrSource('');
                  setTrTarget('');
                  setTrError(null);
                  trLastKeyRef.current = '';
                  trInputRef.current?.focus();
                }}
              >
                <X size={10} strokeWidth={2.5} />
              </button>
            )}
          </div>

          <div className="isl-tr__box is-out">
            {trBusy ? (
              <span className="isl-tr__wait">{t('island.trBusy')}</span>
            ) : trError ? (
              <span className="isl-tr__err">{trError}</span>
            ) : trTarget ? (
              <motion.div
                key={trTarget}
                className="isl-tr__result"
                initial={{ opacity: 0, y: 4, filter: 'blur(3px)' }}
                animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                transition={{ duration: 0.34, ease: [0.22, 1, 0.36, 1] }}
              >
                {trTarget}
              </motion.div>
            ) : (
              <span className="isl-tr__placeholder">{t('island.trResultHint')}</span>
            )}
            {trTarget && !trBusy && (
              <button
                type="button"
                className="isl-tr__copy"
                onClick={() => {
                  void capture.writeText(trTarget).catch(() => undefined);
                  flashCopied('tr');
                }}
              >
                {trCopied ? <Check size={11} strokeWidth={2.8} /> : <Copy size={11} strokeWidth={2.2} />}
                <span>{trCopied ? t('island.copied') : t('island.copy')}</span>
              </button>
            )}
          </div>
        </div>

        <div className="isl-tr__foot">
          <span>{trProvider ? `${trProvider} · ` : ''}{t('island.trHint')}</span>
        </div>
      </div>
    );
  }

  const hasCard = Boolean(question || answer || errorMsg || memoryBusy || memoryReply);
  const askDone =
    hasCard &&
    !streaming &&
    !memoryBusy &&
    !errorMsg &&
    Boolean(answer || (memoryReply && memoryReply.matchedFrames.length > 0));

  return (
    <div ref={bodyRef} className="isl-ask" onClick={(e) => e.stopPropagation()}>
      <form
        className="isl-ask__bar"
        onSubmit={(e) => {
          e.preventDefault();
          handleAskSubmit();
        }}
      >
        <AskOrb thinking={streaming || memoryBusy} done={askDone} />
        {attachedFile && (
          <span className="isl-ask__att" title={attachedFile.path}>
            {attachedFile.isImage ? <ImageIcon size={11} strokeWidth={2.2} /> : <FileText size={11} strokeWidth={2.2} />}
            <em>{attachedFile.name}</em>
            <button
              type="button"
              aria-label={t('island.close')}
              onClick={() => onClearAttachment?.()}
            >
              <X size={9} strokeWidth={2.6} />
            </button>
          </span>
        )}
        <input
          ref={inputRef}
          type="text"
          className="isl-ask__input"
          placeholder={
            memoryScope
              ? isZh
                ? '找回屏幕记忆，如：刚才看过的报错或网页…'
                : 'Search local screen memory…'
              : streaming
                ? t('island.askThinking')
                : t('island.askPlaceholder')
          }
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            } else if (e.key === 'Tab' && !e.shiftKey) {
              e.preventDefault();
              switchToTranslate();
            }
          }}
        />
        <AnimatePresence>
          {math && (
            <motion.button
              key={math.formatted}
              type="button"
              className={`isl-ask__math cn-numeric${copied ? ' is-copied' : ''}`}
              title={t('island.mathCopy')}
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.92 }}
              transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
              onClick={() => {
                void capture.writeText(math.copyText).catch(() => undefined);
                flashCopied('ask');
              }}
            >
              <span>= {math.formatted}</span>
              {copied && <Check size={11} strokeWidth={2.8} />}
            </motion.button>
          )}
        </AnimatePresence>
        <button
          type="button"
          className={`isl-ask__mode-btn${memoryScope ? ' is-active' : ''}`}
          aria-pressed={memoryScope}
          title={isZh ? '从本机屏幕记忆中视觉找回画面' : 'Search local screen memory'}
          onClick={() => {
            setMemoryScope((v) => !v);
            setMemoryBanner(null);
            window.setTimeout(() => inputRef.current?.focus(), 20);
          }}
        >
          <History size={11} strokeWidth={2.2} />
          <span>{isZh ? '记忆' : 'Memory'}</span>
        </button>
        <button
          type="button"
          className="isl-ask__mode-btn"
          title={t('island.askToTranslate')}
          onClick={switchToTranslate}
        >
          文A
        </button>
        <button type="button" className="isl-ask__close" aria-label={t('island.close')} onClick={onClose}>
          <X size={13} strokeWidth={2.3} />
        </button>
      </form>

      <AnimatePresence initial={false}>
        {hasCard && (
          <motion.div
            key="ask-body"
            className="isl-ask__card"
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0, transition: { duration: 0.2, ease: [0.22, 1, 0.36, 1] } }}
            exit={{ opacity: 0, transition: { duration: 0.12 } }}
          >
            <div className="isl-ask__sep" />
            {question && (
              <div className="isl-ask__q-row">
                <span className="isl-ask__q">{question}</span>
              </div>
            )}
            <div
              ref={ansWrapRef}
              className="isl-ask__ans-wrap"
              onScroll={(e) => {
                const el = e.currentTarget;
                autoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
              }}
            >
              {errorMsg ? (
                <div className="isl-ask__err">{errorMsg}</div>
              ) : memoryBusy || memoryReply ? (
                <div style={{ padding: '4px 0 6px' }} data-privacy-blur={privacyBlur ? 'true' : 'false'}>
                  <MemoryRecallStage
                    runKey={`isl-mem-${memoryRunSeq}`}
                    loading={memoryBusy}
                    items={memoryMatchedItems}
                    ambientItems={memoryAmbientItems}
                    liveProgress={memoryLive}
                    totalMatchedCount={memoryReply?.matchedFrames.length ?? 0}
                    totalCorpusCount={memoryReply?.totalFrames ?? memoryLive?.totalCount}
                    size="sm"
                    surface="dark"
                    maxHero={4}
                    sensitive={privacyBlur}
                    openOriginalLabel={isZh ? '打开屏幕时间' : 'Open'}
                    onOpenOriginal={
                      memoryReply?.matchedFrames.length
                        ? () => {
                            void screenRecord.openWindow('frames').catch(() => undefined);
                            onClose();
                          }
                        : undefined
                    }
                    onSelectItem={() => {
                      void screenRecord.openWindow('frames').catch(() => undefined);
                      onClose();
                    }}
                    actions={memoryActions}
                    statusBanner={memoryBanner}
                  />
                </div>
              ) : (
                <>
                  {((streaming && !answer) || Boolean(reasoning) || (thoughtMs !== null && thoughtMs >= 1200)) && (
                    <div style={{ marginBottom: answer ? 8 : 0 }}>
                      <ThoughtMatrix
                        active={streaming && !answer}
                        reasoning={reasoning}
                        startedAt={thoughtStartedAt}
                        durationMs={thoughtMs}
                        size="sm"
                        surface="dark"
                        statusText={streaming && !answer && !reasoning ? t('island.askThinking') : undefined}
                        seed={chatIdRef.current || 'isl-ask'}
                      />
                    </div>
                  )}
                  {answer && (
                    <div className="isl-ask__ans">
                      <ShimmerStreamText text={answer} streaming={streaming} />
                    </div>
                  )}
                </>
              )}
            </div>

            {!streaming && !memoryBusy && (
              <motion.div
                className="isl-ask__foot"
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0, transition: { duration: 0.2, ease: [0.22, 1, 0.36, 1] } }}
              >
                <span className="isl-ask__model">
                  {memoryReply ? (isZh ? '本机屏幕记忆' : 'Local Memory') : modelName || 'ClipFlow AI'}
                </span>
                <div className="isl-ask__foot-acts">
                  {answer && (
                    <button
                      type="button"
                      className="isl-ask__fbtn"
                      onClick={() => {
                        void capture.writeText(answer).catch(() => undefined);
                        flashCopied('ask');
                      }}
                    >
                      {copied ? <Check size={11} strokeWidth={2.8} /> : <Copy size={11} strokeWidth={2.2} />}
                      <span>{copied ? t('island.copied') : t('island.copy')}</span>
                    </button>
                  )}
                  <button type="button" className="isl-ask__fbtn" onClick={resetAsk}>
                    <RotateCcw size={11} strokeWidth={2.2} />
                    <span>{t('island.askNew')}</span>
                  </button>
                </div>
              </motion.div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
