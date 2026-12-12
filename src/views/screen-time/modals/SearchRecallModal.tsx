// ⌘K / Ctrl+K 全局瞬间搜画面（FTS5 中英文秒搜）+ ✦ 对话式问记忆。

import { useQueryClient } from '@tanstack/react-query';
import { Calendar, Search, Sparkles, Star, X } from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { useRecedeBackdrop } from '@/lib/motion';
import { assetUrl } from '@/lib/platform';
import type { AskMemoryReply, SrFrameItem } from '@/lib/types';
import { notify } from '@/ui/overlays';

import { formatClock } from '../format';
import { useScreenTime } from '../useScreenTimeState';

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
  onClose,
  onSelectFrame,
}: {
  open: boolean;
  initialQuery?: string;
  initialMode?: 'search' | 'ask';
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
  const [busy, setBusy] = useState(false);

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

  useRecedeBackdrop(open);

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
    const timer = window.setTimeout(async () => {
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
    }, 120);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [open, mode, query, starredOnly, dayOnly, st.dayKey]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  const handleAsk = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!query.trim()) return;
    setBusy(true);
    try {
      const reply = await screenRecord.askMemory(query.trim(), st.dayKey);
      setAskReply(reply);
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="st-modal-backdrop"
      data-privacy-blur={st.privacyBlur ? 'true' : 'false'}
      onClick={onClose}
    >
      <div
        className="st-modal"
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
                title={isZh ? `仅搜当前日期 (${st.dayKey})` : `Only ${st.dayKey}`}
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
                title={isZh ? '只显示标星收藏的画面' : 'Show starred frames only'}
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
                        src={assetUrl(f.relPath)}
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
                      <Star size={12} fill={f.starred ? 'currentColor' : 'none'} />
                    </button>
                  </div>
                ))}
              </div>
            )
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {askReply ? (
                <>
                  <div
                    style={{
                      padding: 14,
                      borderRadius: 12,
                      background: 'var(--st-card-subtle)',
                      whiteSpace: 'pre-wrap',
                      lineHeight: 1.65,
                      fontSize: 13,
                    }}
                  >
                    {askReply.answerMd}
                  </div>
                  {askReply.matchedFrames.length > 0 && (
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))',
                        gap: 8,
                      }}
                    >
                      {askReply.matchedFrames.map((f, idx) => (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => onSelectFrame(askReply.matchedFrames, idx)}
                          style={{
                            borderRadius: 8,
                            overflow: 'hidden',
                            background: 'var(--st-card-subtle)',
                            boxShadow: 'var(--st-shadow-card)',
                            padding: 0,
                          }}
                        >
                          <img
                            src={assetUrl(f.relPath)}
                            alt=""
                            loading="lazy"
                            decoding="async"
                            className="st-sensitive"
                            style={{ width: '100%', aspectRatio: '16 / 10', objectFit: 'cover', display: 'block' }}
                          />
                        </button>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <div className="st-empty" style={{ padding: '26px 12px' }}>
                  <span style={{ fontSize: 12.5, color: 'var(--st-ink-3)' }}>
                    {busy ? '…' : isZh ? '按 Enter 检索本地 7 天视觉画面与窗口轨迹' : 'Press Enter to query your local 7-day history'}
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
