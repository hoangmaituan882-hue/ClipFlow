// 搜画面（FTS5 + 宽松 OR + 符号兜底秒搜）+ ✦ 问记忆（跨历史视觉召回流）。

import '../styles/ai-recall.css';

import { useQueryClient } from '@tanstack/react-query';
import {
  Bot,
  Calendar,
  Copy,
  Image as ImageIcon,
  Loader2,
  MapPin,
  Search,
  Sparkles,
  Star,
  StickyNote,
  X,
} from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { useFluidPresence } from '@/lib/fluidSpring';
import { capture, notes, screenRecord } from '@/lib/ipc';
import { renderMarkdown } from '@/lib/markdown';
import { useRecedeBackdrop } from '@/lib/motion';
import { modKey, shortcutLabel, srThumbUrl } from '@/lib/platform';
import type { AskMemoryReply, LocalOcrBackfillStatus, RecallStreamEvent, SrFrameItem } from '@/lib/types';
import {
  MemoryRecallStage,
  type MemoryRecallAction,
  type MemoryRecallItem,
  type MemoryRecallLiveProgress,
  type MemoryRecallStatusBanner,
} from '@/ui/MemoryRecallStage';
import { formatRecallDateLabel } from '@/ui/memoryRecallModel';
import { notify } from '@/ui/overlays';

import {
  extractHighlightTerms,
  formatFrameDateStamp,
  stepGridSelection,
} from '../assistant/assistantViewModel';
import { formatClock } from '../format';
import { ScreenTimeSegmented } from '../ScreenTimeSegmented';
import { useScreenTime } from '../useScreenTimeState';

function frameToRecallItem(
  f: SrFrameItem,
  nowMs: number,
  isZh: boolean,
  matchClue?: string,
): MemoryRecallItem {
  return {
    id: String(f.id),
    thumbUrl: srThumbUrl(f.id, f.fileRev, f.relPath),
    title: f.appName,
    subtitle: f.subwindowName || f.domain || undefined,
    timeLabel: formatClock(f.tsMs),
    dateLabel: formatRecallDateLabel(f.tsMs, nowMs, isZh),
    matchClue,
    starred: Boolean(f.starred),
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 围绕命中词截取 OCR / 窗口标题片段并以安全 <mark> 高亮（支持中文单字与多词，零 innerHTML）。 */
function HighlightedSnippet({ text, query }: { text: string; query: string }) {
  const clean = text.replace(/\s+/g, ' ').trim();
  const terms = extractHighlightTerms(query);
  if (!clean) return <>—</>;
  if (terms.length === 0) return <>{clean.slice(0, 76)}</>;

  const lower = clean.toLowerCase();
  let firstPos = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0 && (firstPos < 0 || idx < firstPos)) firstPos = idx;
  }
  const start = firstPos > 16 ? firstPos - 14 : 0;
  const excerpt = (start > 0 ? '…' : '') + clean.slice(start, start + 92);
  const re = new RegExp(`(${terms.map(escapeRegExp).join('|')})`, 'gi');
  const parts = excerpt.split(re);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="st-ocr-mark">
            {part}
          </mark>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}

/** 安全渲染「问记忆」Markdown 总结（复用全站 DOMPurify 净化，绝不把 **星号** 生吐给用户）。 */
function SafeRecallMarkdown({ markdown }: { markdown: string }) {
  const html = useMemo(() => renderMarkdown(markdown), [markdown]);
  // renderMarkdown 内部经 DOMPurify 严格清洗并禁用 style/form/input
  return <div className="st-recall-md cn-selectable" dangerouslySetInnerHTML={{ __html: html }} />;
}

export function SearchRecallModal({
  open,
  initialQuery = '',
  initialMode = 'search',
  instant = false,
  onClose,
  onSelectFrame,
}: {
  open: boolean;
  initialQuery?: string;
  initialMode?: 'search' | 'ask';
  /** 键盘快捷键（Ctrl+K / Enter）唤起时零动画直出，匹配 Raycast 级即时响应 */
  instant?: boolean;
  onClose: () => void;
  onSelectFrame: (frames: SrFrameItem[], index: number) => void;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();

  const [mode, setMode] = useState<'search' | 'ask'>(initialMode);
  const [query, setQuery] = useState(initialQuery);
  const [starredOnly, setStarredOnly] = useState(false);
  const [dayOnly, setDayOnly] = useState(false);
  const [appFilterId, setAppFilterId] = useState<number | null>(null);
  const [appFilterName, setAppFilterName] = useState<string>('');
  const [hits, setHits] = useState<SrFrameItem[]>([]);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [kbActive, setKbActive] = useState(false);
  const [askReply, setAskReply] = useState<AskMemoryReply | null>(null);
  const [askLive, setAskLive] = useState<MemoryRecallLiveProgress | null>(null);
  const [askClues, setAskClues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [askRunSeq, setAskRunSeq] = useState(0);
  const [askBanner, setAskBanner] = useState<MemoryRecallStatusBanner | null>(null);
  const [localOcr, setLocalOcr] = useState<LocalOcrBackfillStatus | null>(null);
  const [searchRev, setSearchRev] = useState(0);
  const activeAskRunIdRef = useRef<string | null>(null);
  const searchSeqRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  const modeOptions = useMemo<{ value: 'search' | 'ask'; label: string }[]>(
    () => [
      { value: 'search', label: isZh ? '搜画面' : 'Frames' },
      { value: 'ask', label: isZh ? '问记忆' : 'Ask' },
    ],
    [isZh],
  );

  // 从当前结果或高频应用中提取最多 4 个快捷应用筛选胶囊
  const quickApps = useMemo(() => {
    const map = new Map<number, { id: number; name: string; count: number }>();
    for (const h of hits) {
      const prev = map.get(h.appId);
      if (prev) prev.count += 1;
      else map.set(h.appId, { id: h.appId, name: h.appName, count: 1 });
    }
    const list = Array.from(map.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 4);
    if (appFilterId !== null && appFilterName && !list.some((a) => a.id === appFilterId)) {
      list.unshift({ id: appFilterId, name: appFilterName, count: 0 });
    }
    return list.slice(0, 4);
  }, [hits, appFilterId, appFilterName]);

  useEffect(() => {
    if (!open || mode !== 'search') return;
    let alive = true;
    void screenRecord
      .localOcrStatus(dayOnly ? st.dayKey : null)
      .then((s) => {
        if (alive) setLocalOcr(s);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [open, mode, dayOnly, st.dayKey, searchRev]);

  useEvent('screen-record-local-ocr-progress', (payload) => {
    if (!open) return;
    setLocalOcr(payload);
    if (!payload.running) {
      setSearchRev((n) => n + 1);
    }
  });

  // 「试试」近期热词胶囊（来源于真实项目与命中应用/域名）
  const tryChips = useMemo(() => {
    const set = new Set<string>();
    for (const p of st.sidebarSummary?.projects ?? []) {
      if (p.name.trim()) set.add(p.name.trim());
    }
    for (const h of hits) {
      if (h.domain) set.add(h.domain);
      else if (h.appName) set.add(h.appName);
      if (set.size >= 5) break;
    }
    for (const fallback of isZh ? ['错误', 'TODO', 'GitHub', '设置'] : ['error', 'TODO', 'GitHub', 'docs']) {
      if (set.size >= 5) break;
      set.add(fallback);
    }
    return Array.from(set).slice(0, 5);
  }, [hits, isZh, st.sidebarSummary?.projects]);

  useRecedeBackdrop(open && !instant);
  const presence = useFluidPresence(open, instant ? 0 : 140, instant);

  const prevFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (open) {
      prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      return () => {
        const prev = prevFocusRef.current;
        if (prev && prev.isConnected) prev.focus({ preventScroll: true });
      };
    }
    return undefined;
  }, [open]);

  useEffect(() => {
    if (open) {
      setMode(initialMode);
      setQuery(initialQuery);
      setSelectedIdx(0);
      setKbActive(false);
      window.requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open, initialMode, initialQuery]);

  useEffect(() => {
    if (!open || mode !== 'search') return;
    let alive = true;
    const seq = ++searchSeqRef.current;
    const delay = query.trim() ? 120 : 0;
    const timer = window.setTimeout(() => {
      void (async () => {
        setBusy(true);
        try {
          const res = await screenRecord.searchFrames(query, {
            appId: appFilterId,
            dayKey: dayOnly ? st.dayKey : null,
            starredOnly,
            limit: 48,
          });
          if (alive && searchSeqRef.current === seq) {
            setHits(res);
            setSelectedIdx(0);
          }
        } finally {
          if (alive && searchSeqRef.current === seq) setBusy(false);
        }
      })();
    }, delay);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [open, mode, query, appFilterId, starredOnly, dayOnly, st.dayKey, searchRev]);

  // 键盘选中态自动滚动入视口
  useEffect(() => {
    if (!kbActive || mode !== 'search') return;
    const el = gridRef.current?.querySelector<HTMLElement>('[data-selected="true"]');
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [kbActive, mode, selectedIdx]);

  useEffect(() => {
    if (!open && activeAskRunIdRef.current) {
      const id = activeAskRunIdRef.current;
      activeAskRunIdRef.current = null;
      void screenRecord.askMemoryCancel(id).catch(() => undefined);
      setBusy(false);
    }
  }, [open]);

  useEffect(
    () => () => {
      if (activeAskRunIdRef.current) {
        const id = activeAskRunIdRef.current;
        activeAskRunIdRef.current = null;
        void screenRecord.askMemoryCancel(id).catch(() => undefined);
      }
    },
    [],
  );

  const runAsk = useCallback(
    async (questionRaw: string) => {
      const clean = questionRaw.trim();
      if (!clean) return;
      if (activeAskRunIdRef.current) {
        void screenRecord.askMemoryCancel(activeAskRunIdRef.current).catch(() => undefined);
      }
      const nextSeq = askRunSeq + 1;
      const runId = `modal-${Date.now()}-${nextSeq}`;
      activeAskRunIdRef.current = runId;
      const nowMs = Date.now();

      setAskRunSeq(nextSeq);
      setAskBanner(null);
      setAskReply(null);
      setAskClues({});
      setAskLive({
        scannedCount: 0,
        totalCount: 0,
        reelFrames: [],
        discoveredMatches: [],
        clueMap: {},
      });
      setBusy(true);

      const seenReel = new Set<string>();
      const reelBuf: MemoryRecallItem[] = [];
      const seenDiscovered = new Set<string>();
      const discoveredBuf: MemoryRecallItem[] = [];
      const clueBuf: Record<string, string> = {};

      try {
        await screenRecord.askMemoryStream(
          { runId, question: clean, dayKey: st.dayKey },
          (ev: RecallStreamEvent) => {
            if (activeAskRunIdRef.current !== runId) return;
            if (ev.type === 'init') {
              setAskLive((prev) => ({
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
                  reelBuf.push(frameToRecallItem(f, nowMs, isZh));
                }
              }
              for (const hit of ev.newMatches) {
                const id = String(hit.frame.id);
                clueBuf[id] = hit.clue;
                if (!seenDiscovered.has(id)) {
                  seenDiscovered.add(id);
                  discoveredBuf.push(frameToRecallItem(hit.frame, nowMs, isZh, hit.clue));
                }
                if (!seenReel.has(id)) {
                  seenReel.add(id);
                  reelBuf.push(frameToRecallItem(hit.frame, nowMs, isZh, hit.clue));
                }
              }
              setAskLive({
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
              const mergedClues = { ...clueBuf, ...ev.matchClues };
              setAskClues(mergedClues);
              setAskReply(ev.reply);
              setAskLive((prev) =>
                prev
                  ? {
                      ...prev,
                      scannedCount: ev.reply.totalFrames ?? prev.totalCount,
                      totalCount: ev.reply.totalFrames ?? prev.totalCount,
                      clueMap: mergedClues,
                    }
                  : prev,
              );
              setBusy(false);
            }
          },
        );
      } catch (err) {
        if (activeAskRunIdRef.current === runId) {
          notify.error(err);
        }
      } finally {
        if (activeAskRunIdRef.current === runId) {
          setBusy(false);
        }
      }
    },
    [askRunSeq, isZh, st.dayKey],
  );

  const handleAsk = async (e: React.FormEvent) => {
    e.preventDefault();
    await runAsk(query);
  };

  // Spotlight 级键盘交互：Esc 关闭、Tab 切模式、方向键网格选图、Enter 开灯箱、Ctrl/⌘+Enter 问 AI
  useEffect(() => {
    if (!open) return;
    const measureCols = (): number => {
      const grid = gridRef.current;
      if (!grid) return 3;
      const children = Array.from(grid.children) as HTMLElement[];
      if (children.length <= 1) return 1;
      const firstTop = children[0]!.offsetTop;
      let cols = 0;
      for (const ch of children) {
        if (Math.abs(ch.offsetTop - firstTop) <= 4) cols += 1;
        else break;
      }
      return Math.max(1, cols);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'Tab' && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        setMode((m) => (m === 'search' ? 'ask' : 'search'));
        window.requestAnimationFrame(() => inputRef.current?.focus());
        return;
      }
      if (mode !== 'search' || hits.length === 0) return;

      const inInput = document.activeElement === inputRef.current;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || (!inInput && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'))) {
        e.preventDefault();
        if (inInput && e.key === 'ArrowDown') {
          inputRef.current?.blur();
          setKbActive(true);
          setSelectedIdx(0);
          return;
        }
        const cols = measureCols();
        setKbActive(true);
        setSelectedIdx((cur) => stepGridSelection(cur, e.key as 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight', hits.length, cols));
        return;
      }
      if (e.key === 'Enter' && (kbActive || modKey(e))) {
        const target = hits[Math.max(0, Math.min(hits.length - 1, selectedIdx))];
        if (!target) return;
        e.preventDefault();
        if (modKey(e)) {
          st.askAboutFrame(target);
          onClose();
        } else {
          onSelectFrame(hits, Math.max(0, Math.min(hits.length - 1, selectedIdx)));
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, mode, hits, kbActive, selectedIdx, onClose, onSelectFrame, st]);

  const askMatchedItems = useMemo(() => {
    const nowMs = Date.now();
    return (askReply?.matchedFrames ?? []).map((f) =>
      frameToRecallItem(f, nowMs, isZh, askClues[String(f.id)]),
    );
  }, [askClues, askReply?.matchedFrames, isZh]);
  const askAmbientItems = useMemo(() => {
    const nowMs = Date.now();
    const src = askReply?.ambientFrames?.length ? askReply.ambientFrames : hits;
    return src.map((f) => frameToRecallItem(f, nowMs, isZh));
  }, [askReply?.ambientFrames, hits, isZh]);

  const askActions = useMemo<MemoryRecallAction[]>(() => {
    const matched = askReply?.matchedFrames ?? [];
    if (matched.length === 0) return [];
    const primary = matched[0]!;
    const heroSlice = matched.slice(0, 4);
    return [
      {
        id: 'locate',
        label: isZh ? '定位到时间线' : 'Locate',
        icon: MapPin,
        primary: true,
        onClick: () => {
          st.locateFrameInTimeline(primary);
          onClose();
        },
      },
      {
        id: 'copy-ocr',
        label: isZh ? '复制文字' : 'Copy OCR',
        icon: Copy,
        onClick: () => {
          const text = heroSlice
            .map((f) => `[${formatClock(f.tsMs)} ${f.appName}]\n${(f.ocrText || f.subwindowName || '').trim()}`)
            .filter(Boolean)
            .join('\n\n');
          if (!text.trim()) {
            notify.info(isZh ? '命中画面暂无可复制文字' : 'No OCR text in matched frames');
            return;
          }
          void capture
            .writeText(text)
            .then(() => {
              setAskBanner({
                message: isZh ? `已复制 ${heroSlice.length} 帧识别文字` : `Copied OCR from ${heroSlice.length} frames`,
                meta: isZh ? '可直接粘贴使用' : 'Ready to paste',
              });
            })
            .catch(notify.error);
        },
      },
      {
        id: 'star-all',
        label: isZh ? '批量收藏' : 'Star all',
        icon: Star,
        onClick: () => {
          const toStar = heroSlice.filter((f) => !f.starred);
          if (toStar.length === 0) {
            setAskBanner({
              message: isZh ? '这几帧已在收藏夹中' : 'Frames are already starred',
              meta: isZh ? '默认豁免自动清理' : 'Exempt from cleanup',
            });
            return;
          }
          void Promise.all(toStar.map((f) => screenRecord.toggleFrameStar(f.id, true)))
            .then(() => {
              const idSet = new Set(toStar.map((f) => f.id));
              setAskReply((prev) =>
                prev
                  ? {
                      ...prev,
                      matchedFrames: prev.matchedFrames.map((f) =>
                        idSet.has(f.id) ? { ...f, starred: true } : f,
                      ),
                    }
                  : prev,
              );
              void qc.invalidateQueries({ queryKey: ['sr-favorites'] });
              void qc.invalidateQueries({ queryKey: ['sr-day-frames'] });
              setAskBanner({
                message: isZh ? `已收藏 ${toStar.length} 帧画面` : `Starred ${toStar.length} frames`,
                meta: isZh ? '豁免历史压缩与自动清理' : 'Exempt from compression & expiry',
                undoLabel: isZh ? '撤销' : 'Undo',
                onUndo: () => {
                  void Promise.all(toStar.map((f) => screenRecord.toggleFrameStar(f.id, false)))
                    .then(() => {
                      setAskReply((prev) =>
                        prev
                          ? {
                              ...prev,
                              matchedFrames: prev.matchedFrames.map((f) =>
                                idSet.has(f.id) ? { ...f, starred: false } : f,
                              ),
                            }
                          : prev,
                      );
                      void qc.invalidateQueries({ queryKey: ['sr-favorites'] });
                      void qc.invalidateQueries({ queryKey: ['sr-day-frames'] });
                      setAskBanner(null);
                    })
                    .catch(notify.error);
                },
              });
            })
            .catch(notify.error);
        },
      },
      {
        id: 'save-note',
        label: isZh ? '记为便签' : 'Save Note',
        icon: StickyNote,
        onClick: () => {
          const body = heroSlice
            .map(
              (f) =>
                `- ${formatClock(f.tsMs)} **${f.appName}** ${f.subwindowName ? `· ${f.subwindowName}` : ''}\n  ${(f.ocrText || '').replace(/\s+/g, ' ').trim().slice(0, 140)}`,
            )
            .join('\n');
          void notes
            .quickCreate({
              title: query.trim().slice(0, 32) || (isZh ? '屏幕记忆摘录' : 'Screen Recall'),
              body,
              openWindow: false,
            })
            .then(() => {
              setAskBanner({
                message: isZh ? '已保存至 ClipFlow 便签' : 'Saved to ClipFlow Notes',
                meta: isZh ? `含 ${heroSlice.length} 帧摘要` : `${heroSlice.length} frame excerpts`,
              });
            })
            .catch(notify.error);
        },
      },
      {
        id: 'ask-ai',
        label: isZh ? '在 AI 助手深聊' : 'Continue in AI',
        icon: Bot,
        onClick: () => {
          st.askAboutFrame(primary);
          onClose();
        },
      },
    ];
  }, [askReply?.matchedFrames, isZh, onClose, qc, query, st]);

  if (!presence.mounted || typeof document === 'undefined') return null;

  const nowMs = Date.now();
  const safeSelected = Math.max(0, Math.min(Math.max(0, hits.length - 1), selectedIdx));

  return createPortal(
    <div
      className="st-modal-backdrop st-modal-backdrop--fluid"
      data-state={presence.state}
      data-instant={instant ? 'true' : undefined}
      data-privacy-blur={st.privacyBlur ? 'true' : 'false'}
      onClick={onClose}
    >
      <div
        className="st-modal st-modal--fluid st-recall-modal"
        data-state={presence.state}
        data-instant={instant ? 'true' : undefined}
        role="dialog"
        aria-modal="true"
        aria-label={mode === 'ask' ? (isZh ? '问记忆' : 'Ask Memory') : isZh ? '搜索屏幕记忆' : 'Search Screen Memory'}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶栏 Row 1：搜索输入 + 模式滑块分段器（Apple Spotlight 清晰层级，不与筛选按钮混排） */}
        <form
          className="st-recall-head"
          onSubmit={(e) => {
            if (mode === 'ask') {
              void handleAsk(e);
            } else {
              e.preventDefault();
              if (hits.length > 0) {
                onSelectFrame(hits, safeSelected);
              }
            }
          }}
        >
          {mode === 'ask' ? (
            <Sparkles size={16} style={{ color: 'var(--cn-accent)', flex: 'none' }} />
          ) : (
            <Search size={16} style={{ color: 'var(--st-ink-3)', flex: 'none' }} />
          )}
          <input
            ref={inputRef}
            className="st-recall-input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setKbActive(false);
            }}
            aria-label={
              mode === 'ask'
                ? isZh
                  ? '自然语言提问屏幕记忆'
                  : 'Ask your screen history'
                : isZh
                  ? '搜索画面里的 OCR 文字、网页标题或应用'
                  : 'Search OCR text, window titles, or domains'
            }
            placeholder={
              mode === 'ask'
                ? isZh
                  ? '自然语言提问，例如：今天在哪改过灵动岛样式？'
                  : 'Ask your screen history…'
                : isZh
                  ? '搜索画面里的 OCR 文字、网页标题、域名或应用…'
                  : 'Search OCR text, window titles, domains, or apps…'
            }
            autoFocus
          />
          {query && (
            <button
              type="button"
              className="st-recall-clear"
              aria-label={isZh ? '清空输入' : 'Clear search'}
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
            >
              <X size={12} />
            </button>
          )}
          <div className="st-recall-mode-seg">
            <ScreenTimeSegmented
              options={modeOptions}
              value={mode}
              onChange={(next) => {
                setMode(next);
                window.requestAnimationFrame(() => inputRef.current?.focus());
              }}
              ariaLabel={isZh ? '检索模式' : 'Search mode'}
            />
          </div>
          <button
            type="button"
            className="st-icon-btn"
            aria-label={isZh ? '关闭搜索弹窗' : 'Close dialog'}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </form>

        {/* Row 2：独立分组筛选栏（仅搜画面模式，左筛选 + 右实时命中计数） */}
        {mode === 'search' && (
          <div className="st-recall-filterbar">
            <div className="st-recall-filterbar__left">
              <button
                type="button"
                aria-pressed={dayOnly}
                className={`st-search-try-chip${dayOnly ? ' is-on' : ''}`}
                onClick={() => setDayOnly((v) => !v)}
                data-tip={isZh ? `仅搜当前日期 (${st.dayKey})` : `Only ${st.dayKey}`}
              >
                <Calendar size={11} />
                <span>{dayOnly ? st.dayKey.slice(5) : isZh ? '全部日期' : 'All days'}</span>
              </button>
              <button
                type="button"
                aria-pressed={starredOnly}
                className={`st-search-try-chip${starredOnly ? ' is-star' : ''}`}
                onClick={() => setStarredOnly((v) => !v)}
                data-tip={isZh ? '只显示标星收藏的画面' : 'Show starred frames only'}
              >
                <Star size={11} fill={starredOnly ? 'currentColor' : 'none'} />
                <span>{isZh ? '仅收藏' : 'Starred'}</span>
              </button>

              {quickApps.length > 0 && <span className="st-recall-filterbar__sep" aria-hidden="true" />}

              {quickApps.map((app) => {
                const active = appFilterId === app.id;
                return (
                  <button
                    key={app.id}
                    type="button"
                    aria-pressed={active}
                    className={`st-search-try-chip${active ? ' is-on' : ''}`}
                    onClick={() => {
                      if (active) {
                        setAppFilterId(null);
                        setAppFilterName('');
                      } else {
                        setAppFilterId(app.id);
                        setAppFilterName(app.name);
                      }
                    }}
                  >
                    <span className="st-sensitive">{app.name}</span>
                  </button>
                );
              })}
            </div>

            <div className="st-recall-filterbar__right cn-numeric">
              {busy ? (
                <span className="st-recall-busy">
                  <Loader2 size={11.5} className="st-spin" />
                  <span>{isZh ? '检索中…' : 'Searching…'}</span>
                </span>
              ) : (
                <span>
                  {isZh ? `共 ${hits.length} 帧` : `${hits.length} frame${hits.length === 1 ? '' : 's'}`}
                </span>
              )}
            </div>
          </div>
        )}

        {/* Row 3：「试试」近期热词胶囊（仅空输入时展示，输入后让位给结果视野） */}
        {mode === 'search' && !query.trim() && tryChips.length > 0 && (
          <div className="st-search-bar-chips">
            <span className="st-search-bar-chips__lbl">{isZh ? '试试' : 'Try'}</span>
            {tryChips.map((chip) => (
              <button
                key={chip}
                type="button"
                className="st-search-try-chip"
                onClick={() => setQuery(chip)}
              >
                {chip}
              </button>
            ))}
          </div>
        )}

        <div className="st-recall-body">
          {mode === 'search' && localOcr && (localOcr.running || localOcr.pendingCount > 0) && (
            <div className="st-recall-ocr-banner">
              <span>
                {localOcr.running
                  ? isZh
                    ? `正在按需补识文字：${localOcr.processed} / ${localOcr.total}（完成后自动刷新结果并释放内存）`
                    : `Backfilling OCR: ${localOcr.processed} / ${localOcr.total} (auto-refreshes & releases RAM)`
                  : isZh
                    ? `有 ${localOcr.pendingCount} 帧画面尚未提取文字，补识后可搜到画面内完整文本`
                    : `${localOcr.pendingCount} frames haven't been OCR'd yet`}
              </span>
              {localOcr.running ? (
                <button
                  type="button"
                  className="st-search-try-chip"
                  onClick={() => void screenRecord.localOcrBackfillCancel().catch(notify.error)}
                >
                  {isZh ? '取消' : 'Cancel'}
                </button>
              ) : (
                <button
                  type="button"
                  className="st-search-try-chip is-on"
                  onClick={() =>
                    void screenRecord
                      .localOcrBackfillStart({
                        scope: 'search',
                        dayKey: dayOnly ? st.dayKey : null,
                      })
                      .then((s) =>
                        setLocalOcr((prev) =>
                          prev && prev.jobId && prev.jobId === s.jobId && !prev.running ? prev : s,
                        ),
                      )
                      .catch(notify.error)
                  }
                >
                  {isZh ? '补识后搜索' : 'OCR & Search'}
                </button>
              )}
            </div>
          )}

          {mode === 'search' ? (
            busy && hits.length === 0 ? (
              <div className="st-recall-grid">
                {Array.from({ length: 6 }, (_, i) => (
                  <div key={i} className="st-recall-skel">
                    <div className="st-recall-skel__media" />
                    <div className="st-recall-skel__line" />
                    <div className="st-recall-skel__line is-short" />
                  </div>
                ))}
              </div>
            ) : hits.length === 0 ? (
              <div className="st-recall-empty">
                <div className="st-recall-empty__ico">
                  <ImageIcon size={18} strokeWidth={1.5} />
                </div>
                <strong>
                  {query.trim()
                    ? isZh
                      ? `未找到包含「${query.trim()}」的画面`
                      : `No captures matched “${query.trim()}”`
                    : isZh
                      ? '当前筛选条件下暂无画面'
                      : 'No frames match current filters'}
                </strong>
                <span>
                  {isZh
                    ? '可以放宽筛选条件，或改用「问记忆」进行跨历史视觉召回。'
                    : 'Try broadening your filters or switch to Ask Memory for cross-history recall.'}
                </span>
                <div className="st-recall-empty__acts">
                  {dayOnly && (
                    <button
                      type="button"
                      className="st-search-try-chip is-on"
                      onClick={() => setDayOnly(false)}
                    >
                      {isZh ? '扩展到全部日期' : 'Search all days'}
                    </button>
                  )}
                  {starredOnly && (
                    <button
                      type="button"
                      className="st-search-try-chip is-on"
                      onClick={() => setStarredOnly(false)}
                    >
                      {isZh ? '包含未收藏画面' : 'Include unstarred'}
                    </button>
                  )}
                  {appFilterId !== null && (
                    <button
                      type="button"
                      className="st-search-try-chip is-on"
                      onClick={() => {
                        setAppFilterId(null);
                        setAppFilterName('');
                      }}
                    >
                      {isZh ? '清除应用筛选' : 'Clear app filter'}
                    </button>
                  )}
                  {query.trim() && (
                    <button
                      type="button"
                      className="st-search-try-chip"
                      onClick={() => {
                        setMode('ask');
                        void runAsk(query);
                      }}
                    >
                      <Sparkles size={11} />
                      <span>{isZh ? '改用「问记忆」视觉召回' : 'Try Ask Memory'}</span>
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div ref={gridRef} className="st-recall-grid">
                {hits.map((f, idx) => {
                  const isSelected = kbActive && idx === safeSelected;
                  return (
                    <div
                      key={f.id}
                      className="st-frame-tile st-recall-card"
                      data-selected={isSelected ? 'true' : undefined}
                      onMouseEnter={() => {
                        if (kbActive) setKbActive(false);
                      }}
                    >
                      <button
                        type="button"
                        className="st-frame-tile__trigger"
                        aria-label={`${f.appName} ${formatFrameDateStamp(f.tsMs, nowMs, isZh)}`}
                        onClick={() => onSelectFrame(hits, idx)}
                      >
                        <div className="st-recall-card__media">
                          <img
                            src={srThumbUrl(f.id, f.fileRev, f.relPath)}
                            alt=""
                            loading="lazy"
                            decoding="async"
                            className="st-sensitive"
                          />
                          <span className="st-recall-card__stamp cn-numeric">
                            {formatFrameDateStamp(f.tsMs, nowMs, isZh)}
                          </span>
                        </div>
                        <div className="st-recall-card__info">
                          <div className="st-recall-card__row">
                            <span className="cn-truncate st-sensitive">{f.appName}</span>
                            {f.domain && (
                              <span className="st-recall-card__dom cn-truncate st-sensitive">
                                {f.domain}
                              </span>
                            )}
                          </div>
                          <span className="st-recall-card__snip cn-truncate st-sensitive">
                            <HighlightedSnippet text={f.ocrText || f.subwindowName || ''} query={query} />
                          </span>
                        </div>
                      </button>

                      {/* 卡片右上角克制悬停快操（定位 / 问 AI / 收藏） */}
                      <div className="st-recall-card__actions">
                        <button
                          type="button"
                          className="st-recall-mini-btn"
                          aria-label={isZh ? '定位到时间线' : 'Locate in timeline'}
                          title={isZh ? '定位到时间线' : 'Locate in timeline'}
                          onClick={(e) => {
                            e.stopPropagation();
                            st.locateFrameInTimeline(f);
                            onClose();
                          }}
                        >
                          <MapPin size={11.5} />
                        </button>
                        <button
                          type="button"
                          className="st-recall-mini-btn"
                          aria-label={isZh ? '带此画面问 AI' : 'Ask AI about this frame'}
                          title={isZh ? '带此画面问 AI' : 'Ask AI about this frame'}
                          onClick={(e) => {
                            e.stopPropagation();
                            st.askAboutFrame(f);
                            onClose();
                          }}
                        >
                          <Bot size={11.5} />
                        </button>
                        <button
                          type="button"
                          className={`st-recall-mini-btn st-recall-mini-btn--star${f.starred ? ' is-on' : ''}`}
                          aria-pressed={Boolean(f.starred)}
                          aria-label={f.starred ? (isZh ? '取消收藏' : 'Unstar') : isZh ? '收藏' : 'Star'}
                          title={f.starred ? (isZh ? '取消收藏' : 'Unstar') : isZh ? '标星收藏' : 'Star frame'}
                          onClick={(e) => {
                            e.stopPropagation();
                            const next = !f.starred;
                            setHits((prev) =>
                              starredOnly && !next
                                ? prev.filter((x) => x.id !== f.id)
                                : prev.map((x) => (x.id === f.id ? { ...x, starred: next } : x)),
                            );
                            void screenRecord
                              .toggleFrameStar(f.id, next)
                              .then(() => {
                                void qc.invalidateQueries({ queryKey: ['sr-app-detail'] });
                                void qc.invalidateQueries({ queryKey: ['sr-storage-overview'] });
                                void qc.invalidateQueries({ queryKey: ['sr-moments'] });
                              })
                              .catch(notify.error);
                          }}
                        >
                          <Star size={11.5} fill={f.starred ? 'currentColor' : 'none'} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {busy || askReply ? (
                <>
                  <MemoryRecallStage
                    runKey={`recall-modal-${askRunSeq}`}
                    loading={busy}
                    items={askMatchedItems}
                    ambientItems={askAmbientItems}
                    liveProgress={askLive}
                    totalMatchedCount={askReply?.matchedFrames.length ?? 0}
                    totalCorpusCount={askReply?.totalFrames ?? askLive?.totalCount}
                    size="md"
                    surface="auto"
                    maxHero={4}
                    sensitive
                    openOriginalLabel={isZh ? '在时间线查看' : 'Open Timeline'}
                    onOpenOriginal={
                      askReply?.matchedFrames[0]
                        ? () => {
                            st.locateFrameInTimeline(askReply.matchedFrames[0]!);
                            onClose();
                          }
                        : undefined
                    }
                    onSelectItem={(_, idx) => {
                      if (askReply?.matchedFrames.length) {
                        onSelectFrame(askReply.matchedFrames, idx);
                      }
                    }}
                    actions={askActions}
                    statusBanner={askBanner}
                  />
                  {!busy && askReply && askReply.answerMd.trim() && (
                    <div className="st-recall-summary-card">
                      <SafeRecallMarkdown markdown={askReply.answerMd} />
                    </div>
                  )}
                </>
              ) : (
                <div className="st-recall-empty">
                  <div className="st-recall-empty__ico">
                    <Sparkles size={18} strokeWidth={1.6} style={{ color: 'var(--cn-accent)' }} />
                  </div>
                  <strong>{isZh ? '跨历史视觉召回（本地离线秒查）' : 'Visual Memory Recall (100% Local)'}</strong>
                  <span>
                    {isZh
                      ? '输入关键词、项目名或应用，按 Enter 逐段回溯匹配历史画面与相关活动。'
                      : 'Type a keyword, project, or app and press Enter to scan across your screen history.'}
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* 底部 Spotlight 风格微快捷键提示栏 */}
        <footer className="st-recall-foot">
          {mode === 'search' ? (
            <>
              <span><kbd>↑↓←→</kbd> {isZh ? '选择' : 'Move'}</span>
              <span><kbd>↵</kbd> {isZh ? '查看大图' : 'Open'}</span>
              <span><kbd>{shortcutLabel('Ctrl+↵')}</kbd> {isZh ? '问 AI' : 'Ask AI'}</span>
            </>
          ) : (
            <span><kbd>↵</kbd> {isZh ? '开始视觉召回' : 'Recall'}</span>
          )}
          <span style={{ marginLeft: 'auto' }}><kbd>Tab</kbd> {isZh ? '切换模式' : 'Switch'}</span>
          <span><kbd>Esc</kbd> {isZh ? '关闭' : 'Close'}</span>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
