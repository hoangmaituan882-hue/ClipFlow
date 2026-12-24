// 零依赖、防 XSS 的轻量 Markdown + 交互式待办复选框渲染器。
// 点击任意复选框会即时回写对应行（- [ ] ↔ - [x]）；点击链接通过 system.openUrl 在系统浏览器打开。

import './notes-markdown.css';

import { Check } from 'lucide-react';
import React, { useLayoutEffect, useRef } from 'react';

import { system } from '@/lib/ipc/system';
import { renderChineseBreaks, zhHeadingProps } from '@/lib/typography';

import { syncCanvasTextAvoidance, type CanvasObstacleBox } from './noteCanvasAvoidance';
import { syncTodoScribbleOverlays } from './noteSketchStrike';

const TODO_RE = /^(\s*)[-*+]\s+\[([ xX])\]\s*(.*)$/;
const BULLET_RE = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const HEADING_RE = /^(#{1,3})\s+(.*)$/;
const QUOTE_RE = /^>\s?(.*)$/;
const HR_RE = /^(\s*[-*_]\s*){3,}$/;

const INLINE_RE =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|<u>[^<\n]+<\/u>|\*[^*\n]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"']+))/gi;

function renderInline(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) {
      out.push(text.slice(last, idx));
    }
    const token = m[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      out.push(
        <code key={key++} className="hmn-md__code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (
      (token.startsWith('**') && token.endsWith('**')) ||
      (token.startsWith('__') && token.endsWith('__'))
    ) {
      out.push(<strong key={key++}>{renderInline(token.slice(2, -2))}</strong>);
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      out.push(<del key={key++}>{renderInline(token.slice(2, -2))}</del>);
    } else if (token.toLowerCase().startsWith('<u>') && token.toLowerCase().endsWith('</u>')) {
      out.push(<u key={key++}>{renderInline(token.slice(3, -4))}</u>);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      out.push(<em key={key++}>{renderInline(token.slice(1, -1))}</em>);
    } else if (m[2] && m[3]) {
      const href = m[3];
      out.push(
        <a
          key={key++}
          className="hmn-md__link"
          href={href}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void system.openUrl(href).catch(() => undefined);
          }}
        >
          {m[2]}
        </a>,
      );
    } else if (m[4]) {
      const href = m[4];
      out.push(
        <a
          key={key++}
          className="hmn-md__link"
          href={href}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void system.openUrl(href).catch(() => undefined);
          }}
        >
          {href}
        </a>,
      );
    } else {
      out.push(token);
    }
    last = idx + token.length;
  }
  if (last < text.length) {
    out.push(text.slice(last));
  }
  return out;
}

export interface NoteMarkdownProps {
  body: string;
  fontFamily: string;
  fontSize?: number;
  fontWeight?: number;
  emptyPlaceholder?: string;
  canvasObstacles?: CanvasObstacleBox[];
  onToggleTodo?: (lineIndex: number) => void;
  onDoubleClick?: () => void;
}

export function NoteMarkdown({
  body,
  fontFamily,
  fontSize = 17,
  fontWeight = 400,
  emptyPlaceholder,
  canvasObstacles,
  onToggleTodo,
  onDoubleClick,
}: NoteMarkdownProps) {
  const rootRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const sync = () => {
      syncCanvasTextAvoidance(el, canvasObstacles ?? [], ':scope > *');
      syncTodoScribbleOverlays(el, null, {
        rowSelector: '.hmn-md__todo',
        bodySelector: '.hmn-md__todo-text',
        isDone: (r) => r.classList.contains('is-done'),
      });
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [body, canvasObstacles, fontFamily, fontSize, fontWeight]);

  if (!body.trim()) {
    return (
      <div
        className="hmn-md hmn-md--empty"
        style={{ fontFamily, fontSize, fontWeight }}
        onDoubleClick={onDoubleClick}
      >
        {emptyPlaceholder}
      </div>
    );
  }

  const lines = body.split(/\r?\n/);
  const nodes: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Fenced code block ```
    if (line.trim().startsWith('```')) {
      const start = i;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      nodes.push(
        <pre key={`code-${start}`} className="hmn-md__pre">
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    if (line.trim() === '') {
      nodes.push(<div key={`gap-${i}`} className="hmn-md__gap" />);
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      nodes.push(<hr key={`hr-${i}`} className="hmn-md__hr" />);
      i += 1;
      continue;
    }

    const heading = line.match(HEADING_RE);
    if (heading) {
      const level = heading[1]!.length;
      const rawHeading = heading[2]!;
      const plainHeading = !INLINE_RE.test(rawHeading);
      INLINE_RE.lastIndex = 0;
      nodes.push(
        <div
          key={`h-${i}`}
          className={`hmn-md__h hmn-md__h${level}`}
          {...(plainHeading ? zhHeadingProps(rawHeading) : {})}
        >
          {plainHeading ? renderChineseBreaks(rawHeading) : renderInline(rawHeading)}
        </div>,
      );
      i += 1;
      continue;
    }

    const todo = line.match(TODO_RE);
    if (todo) {
      const lineIdx = i;
      const indent = Math.min(3, Math.floor((todo[1]?.length ?? 0) / 2));
      const checked = todo[2] === 'x' || todo[2] === 'X';
      nodes.push(
        <div
          key={`todo-${i}`}
          className={`hmn-md__todo${checked ? ' is-done' : ''}`}
          style={{ paddingLeft: indent * 16 }}
        >
          <button
            type="button"
            role="checkbox"
            aria-checked={checked}
            className={`hmn-md__check${checked ? ' is-checked' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleTodo?.(lineIdx);
            }}
          >
            {checked && <Check size={11} strokeWidth={3} />}
          </button>
          <span className="hmn-md__todo-text">{renderInline(todo[3]!)}</span>
        </div>,
      );
      i += 1;
      continue;
    }

    const bullet = line.match(BULLET_RE);
    if (bullet) {
      const indent = Math.min(3, Math.floor((bullet[1]?.length ?? 0) / 2));
      nodes.push(
        <div key={`ul-${i}`} className="hmn-md__li" style={{ paddingLeft: indent * 16 }}>
          <span className="hmn-md__dot" aria-hidden="true">
            •
          </span>
          <span className="hmn-md__li-text">{renderInline(bullet[2]!)}</span>
        </div>,
      );
      i += 1;
      continue;
    }

    const ordered = line.match(ORDERED_RE);
    if (ordered) {
      const indent = Math.min(3, Math.floor((ordered[1]?.length ?? 0) / 2));
      nodes.push(
        <div key={`ol-${i}`} className="hmn-md__li" style={{ paddingLeft: indent * 16 }}>
          <span className="hmn-md__num">{ordered[2]}.</span>
          <span className="hmn-md__li-text">{renderInline(ordered[3]!)}</span>
        </div>,
      );
      i += 1;
      continue;
    }

    const quote = line.match(QUOTE_RE);
    if (quote) {
      nodes.push(
        <blockquote key={`q-${i}`} className="hmn-md__quote">
          {renderInline(quote[1]!)}
        </blockquote>,
      );
      i += 1;
      continue;
    }

    nodes.push(
      <p key={`p-${i}`} className="hmn-md__p">
        {renderInline(line)}
      </p>,
    );
    i += 1;
  }

  return (
    <div ref={rootRef} className="hmn-md" style={{ fontFamily, fontSize, fontWeight }} onDoubleClick={onDoubleClick}>
      {nodes}
    </div>
  );
}
