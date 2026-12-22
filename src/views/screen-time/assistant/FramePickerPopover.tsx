// AI 助手输入框内嵌「附带历史画面」选择器：支持实时搜画面（OCR / 标题 / 域名）、切日期与仅收藏，一点附入上下文。

import { Calendar, Image as ImageIcon, Search, Star, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { screenRecord } from '@/lib/ipc';
import { srThumbUrl } from '@/lib/platform';
import type { SrFrameItem } from '@/lib/types';

import { formatFrameDateStamp } from './assistantViewModel';

export function FramePickerPopover({
  dayKey,
  isZh,
  onPick,
  onClose,
}: {
  dayKey: string;
  isZh: boolean;
  onPick: (frame: SrFrameItem) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [dayOnly, setDayOnly] = useState(true);
  const [starredOnly, setStarredOnly] = useState(false);
  const [hits, setHits] = useState<SrFrameItem[]>([]);
  const [loading, setLoading] = useState(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    const raf = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    let alive = true;
    const mySeq = ++seqRef.current;
    const delay = query.trim() ? 130 : 0;
    const timer = window.setTimeout(() => {
      setLoading(true);
      void screenRecord
        .searchFrames(query, {
          dayKey: dayOnly ? dayKey : null,
          starredOnly,
          limit: 18,
        })
        .then((res) => {
          if (alive && seqRef.current === mySeq) {
            setHits(res);
          }
        })
        .catch(() => {
          if (alive && seqRef.current === mySeq) setHits([]);
        })
        .finally(() => {
          if (alive && seqRef.current === mySeq) setLoading(false);
        });
    }, delay);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [query, dayOnly, starredOnly, dayKey]);

  const nowMs = Date.now();

  return (
    <div
      className="st-ai-fp-pop"
      role="dialog"
      aria-label={isZh ? '选择要附带的历史画面' : 'Attach a screen capture'}
    >
      <div className="st-ai-fp-head">
        <Search size={13} className="st-ai-fp-head__ico" />
        <input
          ref={inputRef}
          className="st-ai-fp-input"
          value={query}
          placeholder={isZh ? '搜画面文字、应用或网页标题…' : 'Search screen text, app, or title…'}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }
          }}
        />
        {query && (
          <button
            type="button"
            className="st-ai-fp-clear"
            aria-label={isZh ? '清空关键词' : 'Clear'}
            onClick={() => setQuery('')}
          >
            <X size={11} />
          </button>
        )}
      </div>

      <div className="st-ai-fp-filters">
        <button
          type="button"
          aria-pressed={dayOnly}
          className={`st-ai-fp-chip${dayOnly ? ' is-on' : ''}`}
          onClick={() => setDayOnly((v) => !v)}
        >
          <Calendar size={11} />
          <span>{dayOnly ? (isZh ? `当日 ${dayKey.slice(5)}` : dayKey.slice(5)) : isZh ? '全部日期' : 'All days'}</span>
        </button>
        <button
          type="button"
          aria-pressed={starredOnly}
          className={`st-ai-fp-chip${starredOnly ? ' is-star' : ''}`}
          onClick={() => setStarredOnly((v) => !v)}
        >
          <Star size={11} fill={starredOnly ? 'currentColor' : 'none'} />
          <span>{isZh ? '仅收藏' : 'Starred'}</span>
        </button>
        <span className="st-ai-fp-count cn-numeric">
          {loading
            ? isZh
              ? '检索中…'
              : 'Searching…'
            : isZh
              ? `${hits.length} 帧`
              : `${hits.length} frames`}
        </span>
      </div>

      <div className="st-ai-fp-body">
        {loading && hits.length === 0 ? (
          <div className="st-ai-fp-grid">
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="st-ai-fp-skel" />
            ))}
          </div>
        ) : hits.length === 0 ? (
          <div className="st-ai-fp-empty">
            <ImageIcon size={16} strokeWidth={1.5} style={{ opacity: 0.45 }} />
            <span>{isZh ? '没有找到匹配画面' : 'No matching frames'}</span>
            {dayOnly && (
              <button
                type="button"
                className="st-ai-fp-chip is-on"
                onClick={() => setDayOnly(false)}
              >
                {isZh ? '搜全部日期' : 'Search all days'}
              </button>
            )}
          </div>
        ) : (
          <div className="st-ai-fp-grid">
            {hits.map((f) => (
              <button
                key={f.id}
                type="button"
                className="st-ai-fp-card"
                title={`${f.appName} · ${f.subwindowName || ''}`}
                onClick={() => {
                  onPick(f);
                  onClose();
                }}
              >
                <span className="st-ai-fp-card__media">
                  <img
                    src={srThumbUrl(f.id, f.fileRev, f.relPath)}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    className="st-sensitive"
                  />
                  <span className="st-ai-fp-card__stamp cn-numeric">
                    {formatFrameDateStamp(f.tsMs, nowMs, isZh)}
                  </span>
                </span>
                <span className="st-ai-fp-card__app cn-truncate st-sensitive">{f.appName}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
