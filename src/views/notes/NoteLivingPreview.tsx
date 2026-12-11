// 边缘牌组 State 03 与只读摘要专用的「活字纸笺」渲染组件：
// 与 NoteRichEditor 保持 100% 统一的字形、1px 淡点线、倒计时原位滚动与细墨退行线、以及未打勾逾期计数（已过 X分）。

import './note-living-preview.css';

import { Check } from 'lucide-react';
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { KnownAppEntry, NoteTrigger } from '@/lib/types';

import { parseInlineTodoSegments } from './noteMarkdown';
import { buildSketchyStrikePaths, hashStrikeSeed } from './noteSketchStrike';

import {
  findInlineTriggerSpans,
  formatClockMarginalia,
  formatCountdownDigits,
  formatOverdueElapsed,
} from './noteTriggers';

const TODO_RE = /^(\s*)[-*+]\s+\[([ xX])\]\s*(.*)$/;
const IMAGE_LINE_RE = /^!\[[^\]]*\]\(clipflow-note:\/\/[^)\s]+\)\s*$/;
const AUDIO_LINE_RE = /^\[[^\]]*\]\(clipflow-audio:\/\/[^)\s]+\)\s*$/;

function stripLightMd(raw: string): string {
  return raw
    .replace(/^#{1,6}\s+/, '')
    .replace(/^>\s?/, '“')
    .replace(/<\/?u>/gi, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1');
}

export interface NoteLivingPreviewProps {
  noteId?: string;
  body: string;
  triggers: NoteTrigger[];
  knownApps: KnownAppEntry[];
  nowMs: number;
  emptyPlaceholder?: string;
  emptyColor?: string;
  onToggleTodo?: (origLineIndex: number, inlineIndex?: number, noteId?: string) => void;
}

/**
 * 边缘卡片单行已完成待办的声明式手写涂划组件：
 * - 直接作为 React 子节点挂在 `.hmn-lp__text` 内部，彻底杜绝 DOM 复用残留孤儿笔迹与穿过复选框的问题；
 * - 使用与父级 `transform: rotate() scale()` 无关的本地 `offsetWidth / offsetHeight` 测量尺寸，任何倾斜展开态都像素级贴合文字。
 */
function InlineSketchyStrike({ text }: { text: string }) {
  const hostRef = useRef<HTMLSpanElement>(null);
  const [box, setBox] = useState<{ w: number; h: number }>({ w: 0, h: 0 });

  useLayoutEffect(() => {
    const el = hostRef.current?.parentElement;
    if (!el) return;
    const measure = () => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      setBox((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text]);

  const strokes = useMemo(() => {
    if (box.w < 4 || box.h < 4) return [];
    return buildSketchyStrikePaths(0, 0, box.w, box.h, hashStrikeSeed(text.trim()), 0);
  }, [box.h, box.w, text]);

  return (
    <span ref={hostRef} className="hmn-lp__scribble-host" aria-hidden="true">
      {strokes.length > 0 && (
        <svg className="hmn-lp__scribble" viewBox={`0 0 ${box.w} ${box.h}`}>
          {strokes.map((st, i) => (
            <path
              key={i}
              d={st.d}
              fill="none"
              stroke="currentColor"
              strokeWidth={st.strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeOpacity={st.opacity}
            />
          ))}
        </svg>
      )}
    </span>
  );
}

export const NoteLivingPreview = memo(function NoteLivingPreview({
  noteId,
  body,
  triggers,
  knownApps,
  nowMs,
  emptyPlaceholder,
  emptyColor,
  onToggleTodo,
}: NoteLivingPreviewProps) {
  const { indexedLines, hasNonEmpty } = useMemo(() => {
    const lines = body
      .split(/\r?\n/)
      .map((line, origIdx) => ({ line, origIdx }))
      .filter(({ line }) => {
        const t = line.trim();
        return !IMAGE_LINE_RE.test(t) && !AUDIO_LINE_RE.test(t);
      });
    const nonEmpty = lines.some(({ line }) => line.trim().length > 0);
    return { indexedLines: lines, hasNonEmpty: nonEmpty };
  }, [body]);

  const triggerByKey = useMemo(() => {
    const map = new Map<string, NoteTrigger>();
    for (const tr of triggers) {
      map.set(tr.tokenKey, tr);
    }
    return map;
  }, [triggers]);

  if (!hasNonEmpty) {
    if (!emptyPlaceholder) return null;
    return (
      <span className="hmn-card__empty" style={{ color: emptyColor }}>
        {emptyPlaceholder}
      </span>
    );
  }

  const occurrence = new Map<string, number>();

  return (
    <div className="hmn-lp">
      {indexedLines.slice(0, 4).map(({ line: rawLine, origIdx }, lineIdx) => {
        const todoMatch = rawLine.match(TODO_RE);
        const isTodo = Boolean(todoMatch);
        const isDoneTodo = todoMatch ? todoMatch[2] === 'x' || todoMatch[2] === 'X' : false;
        const content = stripLightMd(todoMatch ? todoMatch[3] ?? '' : rawLine);

        if (!content.trim() && !isTodo) {
          return <div key={lineIdx} className="hmn-lp__line hmn-lp__line--blank" />;
        }

        if (!isTodo) {
          const inlineSegs = parseInlineTodoSegments(rawLine);
          if (inlineSegs.length > 1 || inlineSegs[0]?.kind === 'todo') {
            return (
              <div key={`line-it-${origIdx}`} className="hmn-lp__line hmn-lp__line--mixed">
                {inlineSegs.map((seg, segIdx) => {
                  if (seg.kind === 'text') {
                    return (
                      <span key={`tx-${segIdx}`} className="hmn-lp__inline-txt">
                        {stripLightMd(seg.text)}
                      </span>
                    );
                  }
                  const cleanTodo = stripLightMd(seg.text);
                  return (
                    <span
                      key={`it-${seg.inlineIndex}`}
                      className={`hmn-lp__inline-todo${seg.done ? ' is-done' : ''}`}
                    >
                      {onToggleTodo ? (
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={seg.done}
                          className={`hmn-lp__cb is-clickable${seg.done ? ' is-checked' : ''}`}
                          aria-label={seg.done ? '取消完成' : '勾选完成'}
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            onToggleTodo(origIdx, seg.inlineIndex, noteId);
                          }}
                        >
                          {seg.done && <Check size={10} strokeWidth={3} aria-hidden="true" />}
                        </button>
                      ) : (
                        <span
                          className={`hmn-lp__cb${seg.done ? ' is-checked' : ''}`}
                          aria-hidden="true"
                        >
                          {seg.done && <Check size={10} strokeWidth={3} />}
                        </span>
                      )}
                      <span className="hmn-lp__text">
                        <span className="hmn-lp__text-inner">{cleanTodo}</span>
                        {seg.done && cleanTodo.trim().length > 0 && (
                          <InlineSketchyStrike text={cleanTodo} />
                        )}
                      </span>
                    </span>
                  );
                })}
              </div>
            );
          }
        }

        const spans =
          isDoneTodo || triggerByKey.size === 0 || !content.includes('@')
            ? []
            : findInlineTriggerSpans(content, knownApps, nowMs);
        const nodes: React.ReactNode[] = [];
        let cursor = 0;

        spans.forEach((sp, sIdx) => {
          if (sp.start > cursor) {
            nodes.push(content.slice(cursor, sp.start));
          }
          const base = `${sp.parsed.kind}:${sp.parsed.rawToken.toLowerCase()}`;
          const occ = occurrence.get(base) ?? 0;
          occurrence.set(base, occ + 1);
          const key = `${base}#${occ}`;
          const trig = triggerByKey.get(key);

          if (!trig) {
            nodes.push(sp.parsed.rawToken);
            cursor = sp.end;
            return;
          }

          if (trig.kind === 'countdown' || trig.kind === 'pomodoro') {
            let display = '';
            let prog = 0;
            let isOverdue = false;
            if (trig.status === 'done') {
              const mins = Math.max(1, Math.round((trig.durationMs ?? 60_000) / 60_000));
              display = `✓ ${mins}m`;
            } else if (trig.status === 'fired') {
              const refMs = trig.firedAtMs ?? trig.fireAtMs ?? nowMs;
              display = formatOverdueElapsed(refMs, nowMs);
              isOverdue = nowMs - refMs >= 45_000;
            } else {
              const rem = trig.paused
                ? Math.max(0, trig.remainingMs ?? trig.durationMs ?? 0)
                : Math.max(0, (trig.fireAtMs ?? nowMs) - nowMs);
              display = formatCountdownDigits(rem);
              const total = Math.max(1_000, trig.durationMs ?? rem);
              prog = Math.max(0, Math.min(1, rem / total));
            }
            nodes.push(
              <span
                key={`t-${lineIdx}-${sIdx}`}
                className={`hmn-lp__trig hmn-lp__trig--cd${trig.paused ? ' is-paused' : ''}${
                  trig.status === 'fired' ? ' is-fired' : ''
                }${isOverdue ? ' is-overdue' : ''}${trig.status === 'done' ? ' is-done' : ''}`}
              >
                <span className="hmn-lp__digits">{display}</span>
                {trig.status !== 'done' && (
                  <span
                    className="hmn-lp__inkbar"
                    style={{ '--ink-prog': prog.toFixed(3) } as React.CSSProperties}
                  />
                )}
              </span>,
            );
          } else {
            let meta = '';
            let isOverdue = false;
            if (trig.kind === 'clock') {
              if (trig.status === 'done') meta = '✓';
              else if (trig.status === 'fired') {
                const refMs = trig.firedAtMs ?? trig.fireAtMs ?? nowMs;
                meta = formatOverdueElapsed(refMs, nowMs);
                isOverdue = nowMs - refMs >= 45_000;
              } else if (trig.fireAtMs) {
                meta = formatClockMarginalia(trig.fireAtMs, nowMs);
                isOverdue = nowMs - trig.fireAtMs >= 45_000;
              }
            } else if (trig.kind === 'app') {
              if (trig.status === 'done') meta = '✓';
              else if (trig.status === 'fired') meta = '已打开';
              else meta = trig.appArmedAfterLeave ? '下次切回' : '打开时';
            }
            nodes.push(
              <span
                key={`t-${lineIdx}-${sIdx}`}
                className={`hmn-lp__trig hmn-lp__trig--${trig.kind}${
                  trig.status === 'fired' ? ' is-fired' : ''
                }${isOverdue ? ' is-overdue' : ''}${trig.status === 'done' ? ' is-done' : ''}`}
              >
                <span className="hmn-lp__raw">{sp.parsed.rawToken}</span>
                {meta && <span className="hmn-lp__meta">{meta}</span>}
              </span>,
            );
          }
          cursor = sp.end;
        });

        if (cursor < content.length) {
          nodes.push(content.slice(cursor));
        }

        return (
          <div
            key={`${isTodo ? 'todo' : 'line'}-${origIdx}`}
            className={`hmn-lp__line${isTodo ? ' is-todo' : ''}${isDoneTodo ? ' is-done' : ''}`}
          >
            {isTodo &&
              (onToggleTodo ? (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={isDoneTodo}
                  className={`hmn-lp__cb is-clickable${isDoneTodo ? ' is-checked' : ''}`}
                  aria-label={isDoneTodo ? '取消完成' : '勾选完成'}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onToggleTodo(origIdx, undefined, noteId);
                  }}
                >
                  {isDoneTodo && <Check size={10} strokeWidth={3} aria-hidden="true" />}
                </button>
              ) : (
                <span className={`hmn-lp__cb${isDoneTodo ? ' is-checked' : ''}`} aria-hidden="true">
                  {isDoneTodo && <Check size={10} strokeWidth={3} />}
                </span>
              ))}
            <span className="hmn-lp__text">
              <span className="hmn-lp__text-inner">{nodes}</span>
              {isTodo && isDoneTodo && content.trim().length > 0 && (
                <InlineSketchyStrike text={content} />
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
});
