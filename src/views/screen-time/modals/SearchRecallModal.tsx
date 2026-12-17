// ⌘K / Ctrl+K 全局瞬间搜画面（FTS5 中英文秒搜）+ ✦ 对话式问记忆。

import { useQueryClient } from '@tanstack/react-query';
import { Bot, Calendar, Copy, MapPin, Search, Sparkles, Star, StickyNote, X } from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { useFluidPresence } from '@/lib/fluidSpring';
import { capture, notes, screenRecord } from '@/lib/ipc';
import { useRecedeBackdrop } from '@/lib/motion';
import { srThumbUrl } from '@/lib/platform';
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

import { formatClock } from '../format';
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

/** 围绕命中词截取 OCR 片段并以安全 <mark> 高亮（零 innerHTML）。 */
function HighlightedSnippet({ text, query }: { text: string; query: string }) {
  const clean = text.replace(/\s+/g, ' ').trim();
  const terms = query
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 4);
  if (!clean) return <>—</>;
  if (terms.length === 0) return <>{clean.slice(0, 72)}</>;

  const lower = clean.toLowerCase();
  let firstPos = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0 && (firstPos < 0 || idx < firstPos)) firstPos = idx;
  }
  const start = firstPos > 16 ? firstPos - 14 : 0;
  const excerpt = (start > 0 ? '…' : '') + clean.slice(start, start + 88);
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
  const [hits, setHits] = useState<SrFrameItem[]>([]);
  const [askReply, setAskReply] = useState<AskMemoryReply | null>(null);
  const [askLive, setAskLive] = useState<MemoryRecallLiveProgress | null>(null);
  const [askClues, setAskClues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [askRunSeq, setAskRunSeq] = useState(0);
  const [askBanner, setAskBanner] = useState<MemoryRecallStatusBanner | null>(null);
  const [localOcr, setLocalOcr] = useState<LocalOcrBackfillStatus | null>(null);
  const [searchRev, setSearchRev] = useState(0);
  const activeAskRunIdRef = useRef<string | null>(null);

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

  // ReMynd / LUCI 风格「试试」近期热词胶囊（来源于真实项目、已命中应用/域名）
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

  // 仅鼠标点击打开时启用背景轻退，快捷键唤起直出零阻滞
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
    }
  }, [open, initialMode, initialQuery]);

  useEffect(() => {
    if (!open || mode !== 'search') return;
    let alive = true;
    const timer = window.setTimeout(() => {
      void (async () => {
        setBusy(true);
        try {
          const res = await screenRecord.searchFrames(query, {
            dayKey: dayOnly ? st.dayKey : null,
            starredOnly,
            limit: 36,
          });
          if (alive) setHits(res);
        } finally {
          if (alive) setBusy(false);
        }
      })();
    }, 120);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [open, mode, query, starredOnly, dayOnly, st.dayKey, searchRev]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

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

  const handleAsk = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = query.trim();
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
  };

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

  return createPortal(
    <div
      className="st-modal-backdrop st-modal-backdrop--fluid"
      data-state={presence.state}
      data-instant={instant ? 'true' : undefined}
      data-privacy-blur={st.privacyBlur ? 'true' : 'false'}
      onClick={onClose}
    >
      <div
        className="st-modal st-modal--fluid"
        data-state={presence.state}
        data-instant={instant ? 'true' : undefined}
        role="dialog"
        aria-modal="true"
        aria-label={mode === 'ask' ? (isZh ? '问记忆' : 'Ask Memory') : isZh ? '搜索屏幕记忆' : 'Search Screen Memory'}
        style={{ width: 'min(680px, 96vw)', maxHeight: '80vh', padding: 0, overflow: 'hidden', gap: 0 }}
        onClick={(e) => e.stopPropagation()}
      >
        <form
          onSubmit={(e) => {
            if (mode === 'ask') void handleAsk(e);
            else e.preventDefault();
          }}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '12px 16px',
            borderBottom: '0.5px solid var(--st-line)',
          }}
        >
          {mode === 'ask' ? (
            <Sparkles size={16} style={{ color: 'var(--st-flow)', flex: 'none' }} />
          ) : (
            <Search size={16} style={{ color: 'var(--st-ink-3)', flex: 'none' }} />
          )}
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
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
                  ? '搜索画面里的 OCR 文字、网页标题或应用…'
                  : 'Search OCR text, window titles, or domains…'
            }
            autoFocus
            style={{
              flex: 1,
              border: 'none',
              outline: 'none',
              background: 'transparent',
              fontSize: 14,
              color: 'var(--st-ink)',
            }}
          />
          {mode === 'search' && (
            <>
              <button
                type="button"
                aria-pressed={dayOnly}
                className={`st-pill-btn${dayOnly ? ' st-pill-btn--primary' : ''}`}
                style={{ height: 26, fontSize: 11.5 }}
                onClick={() => setDayOnly((v) => !v)}
                data-tip={isZh ? `仅搜当前日期 (${st.dayKey})` : `Only ${st.dayKey}`}
              >
                <Calendar size={11.5} />
                <span>{dayOnly ? st.dayKey.slice(5) : isZh ? '全部日期' : 'All days'}</span>
              </button>
              <button
                type="button"
                aria-pressed={starredOnly}
                className={`st-pill-btn${starredOnly ? ' st-pill-btn--primary' : ''}`}
                style={{
                  height: 26,
                  fontSize: 11.5,
                  ...(starredOnly ? { background: '#d99014', borderColor: '#d99014', color: '#fff' } : {}),
                }}
                onClick={() => setStarredOnly((v) => !v)}
                data-tip={isZh ? '只显示标星收藏的画面' : 'Show starred frames only'}
              >
                <Star size={11.5} fill={starredOnly ? 'currentColor' : 'none'} />
                <span>{isZh ? '仅收藏' : 'Starred'}</span>
              </button>
            </>
          )}
          <button
            type="button"
            aria-pressed={mode === 'search'}
            className={`st-pill-btn${mode === 'search' ? ' st-pill-btn--primary' : ''}`}
            style={{ height: 26, fontSize: 11.5 }}
            onClick={() => setMode('search')}
          >
            {isZh ? '搜画面' : 'Frames'}
          </button>
          <button
            type="button"
            aria-pressed={mode === 'ask'}
            className={`st-pill-btn${mode === 'ask' ? ' st-pill-btn--primary' : ''}`}
            style={{ height: 26, fontSize: 11.5 }}
            onClick={() => setMode('ask')}
          >
            <Sparkles size={12} />
            <span>{isZh ? '问记忆' : 'Ask'}</span>
          </button>
          <button
            type="button"
            className="st-icon-btn"
            aria-label={isZh ? '关闭搜索弹窗' : 'Close dialog'}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </form>

        {/* ReMynd / LUCI 风格「试试」热词胶囊条 */}
        {mode === 'search' && tryChips.length > 0 && (
          <div className="st-search-bar-chips">
            <span className="st-search-bar-chips__lbl">{isZh ? '试试' : 'Try'}</span>
            {tryChips.map((chip) => (
              <button
                key={chip}
                type="button"
                aria-pressed={query.trim().toLowerCase() === chip.toLowerCase()}
                className={`st-search-try-chip${query.trim().toLowerCase() === chip.toLowerCase() ? ' is-on' : ''}`}
                onClick={() => setQuery(query.trim().toLowerCase() === chip.toLowerCase() ? '' : chip)}
              >
                {chip}
              </button>
            ))}
          </div>
        )}

        <div style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', padding: 14 }}>
          {mode === 'search' && localOcr && (localOcr.running || localOcr.pendingCount > 0) && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                padding: '7px 10px',
                marginBottom: 10,
                borderRadius: 9,
                fontSize: 12,
                background: 'color-mix(in oklab, var(--st-accent, #5e5ce6) 10%, var(--st-card-subtle, transparent))',
                border: '0.5px solid color-mix(in oklab, var(--st-accent, #5e5ce6) 24%, transparent)',
              }}
            >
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
            hits.length === 0 ? (
              <div className="st-empty" style={{ padding: '32px 16px' }}>
                <span style={{ fontSize: 12.5, color: 'var(--st-ink-3)' }}>
                  {busy ? '…' : isZh ? '暂无匹配的视觉回溯帧' : 'No matching frames'}
                </span>
              </div>
            ) : (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(185px, 1fr))',
                  gap: 10,
                }}
              >
                {hits.map((f, idx) => (
                  <div
                    key={f.id}
                    className="st-frame-tile"
                    style={{
                      position: 'relative',
                      borderRadius: 10,
                      overflow: 'hidden',
                      background: 'var(--st-card-subtle)',
                      boxShadow: 'var(--st-shadow-card)',
                      textAlign: 'left',
                    }}
                  >
                    <button
                      type="button"
                      className="st-frame-tile__trigger"
                      aria-label={`${f.appName} ${formatClock(f.tsMs)}`}
                      onClick={() => onSelectFrame(hits, idx)}
                    >
                      <img
                        src={srThumbUrl(f.id, f.fileRev, f.relPath)}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        className="st-sensitive"
                        style={{ width: '100%', aspectRatio: '16 / 10', objectFit: 'cover', display: 'block' }}
                      />
                      <div style={{ padding: '7px 9px', display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, fontWeight: 600 }}>
                          <span className="cn-truncate st-sensitive">{f.appName}</span>
                          <span className="cn-numeric" style={{ color: 'var(--st-ink-3)' }}>
                            {formatClock(f.tsMs)}
                          </span>
                        </div>
                        <span className="cn-truncate st-sensitive" style={{ fontSize: 11, color: 'var(--st-ink-3)' }}>
                          <HighlightedSnippet text={f.ocrText || f.subwindowName || ''} query={query} />
                        </span>
                      </div>
                    </button>
                    <button
                      type="button"
                      className={`st-frame-star${f.starred ? ' is-on' : ''}`}
                      aria-pressed={Boolean(f.starred)}
                      aria-label={f.starred ? (isZh ? '取消收藏' : 'Unstar') : isZh ? '收藏' : 'Star'}
                      data-tip={f.starred ? (isZh ? '取消收藏' : 'Unstar') : isZh ? '标星收藏' : 'Star frame'}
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
                      <Star size={12} fill={f.starred ? 'currentColor' : 'none'} />
                    </button>
                  </div>
                ))}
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
                  {!busy && askReply && askReply.matchedSessions.length > 0 && (
                    <div
                      style={{
                        padding: '10px 12px',
                        borderRadius: 10,
                        background: 'var(--st-card-subtle)',
                        whiteSpace: 'pre-wrap',
                        lineHeight: 1.6,
                        fontSize: 12.5,
                        color: 'var(--st-ink-2)',
                      }}
                    >
                      {askReply.answerMd}
                    </div>
                  )}
                </>
              ) : (
                <div className="st-empty" style={{ padding: '26px 12px' }}>
                  <span style={{ fontSize: 12.5, color: 'var(--st-ink-3)' }}>
                    {isZh ? '按 Enter 从本机屏幕记忆中视觉召回相关画面' : 'Press Enter to visually recall matching screen frames'}
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
