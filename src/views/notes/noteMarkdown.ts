// 便签 Markdown 与待办事项列表（- [ ] / - [x]）解析、勾选与智能回车工具。

const TODO_LINE_RE = /^(\s*[-*+]\s+)\[([ xX])\](\s*.*)$/;
const BULLET_LINE_RE = /^(\s*[-*+]\s+)(.*)$/;
const ORDERED_LINE_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const INLINE_TODO_MARKER_RE = /[ \t]+\[([ xX])\][ \t]+/g;

export type InlineTodoSegment =
  | { kind: 'text'; text: string }
  | { kind: 'todo'; done: boolean; text: string; inlineIndex: number; bracketPos: number };

/**
 * 解析单行普通正文中的行内待办块（例如 `今天开会 [ ] 准备PPT [x] 订会议室`）。
 * 仅在行首非独立 `- [ ]` 待办且 `[ ] / [x]` 出现在文字之后时生效。
 */
export function parseInlineTodoSegments(line: string): InlineTodoSegment[] {
  if (!line || TODO_LINE_RE.test(line) || !line.includes('[')) {
    return [{ kind: 'text', text: line }];
  }
  const matches: { index: number; len: number; done: boolean; bracketPos: number }[] = [];
  INLINE_TODO_MARKER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_TODO_MARKER_RE.exec(line)) !== null) {
    // 必须前面已有实质文字才算「放在文字后面」的行内待办
    if (line.slice(0, m.index).trim().length === 0) continue;
    const bracketPos = line.indexOf('[', m.index);
    matches.push({
      index: m.index,
      len: m[0].length,
      done: m[1] === 'x' || m[1] === 'X',
      bracketPos,
    });
  }
  if (matches.length === 0) return [{ kind: 'text', text: line }];

  const out: InlineTodoSegment[] = [];
  const head = line.slice(0, matches[0]!.index);
  if (head.length > 0) out.push({ kind: 'text', text: head });

  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i]!;
    const nextStart = i + 1 < matches.length ? matches[i + 1]!.index : line.length;
    const text = line.slice(cur.index + cur.len, nextStart);
    out.push({
      kind: 'todo',
      done: cur.done,
      text,
      inlineIndex: i,
      bracketPos: cur.bracketPos,
    });
  }
  return out;
}

export interface TodoStats {
  total: number;
  done: number;
}

/** 统计便签正文中的待办事项总数与已完成数（同时涵盖独立待办行与行内待办块）。 */
export function parseTodoStats(body: string): TodoStats {
  if (!body) return { total: 0, done: 0 };
  let total = 0;
  let done = 0;
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(TODO_LINE_RE);
    if (m) {
      total += 1;
      if (m[2] === 'x' || m[2] === 'X') done += 1;
      continue;
    }
    const segs = parseInlineTodoSegments(line);
    for (const seg of segs) {
      if (seg.kind === 'todo') {
        total += 1;
        if (seg.done) done += 1;
      }
    }
  }
  return { total, done };
}

/** 翻转第 `lineIndex` 行待办复选框的状态（支持独立待办行 `- [ ]` 及第 `inlineIndex` 个行内待办 `[ ]`）。 */
export function toggleTodoLine(body: string, lineIndex: number, inlineIndex?: number): string {
  const lines = body.split(/\r?\n/);
  const target = lines[lineIndex];
  if (target === undefined) return body;
  if (inlineIndex !== undefined) {
    const segs = parseInlineTodoSegments(target);
    const hit = segs.find((s) => s.kind === 'todo' && s.inlineIndex === inlineIndex);
    if (!hit || hit.kind !== 'todo') return body;
    const nextChar = hit.done ? ' ' : 'x';
    lines[lineIndex] =
      target.slice(0, hit.bracketPos + 1) + nextChar + target.slice(hit.bracketPos + 2);
    return lines.join('\n');
  }
  const m = target.match(TODO_LINE_RE);
  if (!m) return body;
  const checked = m[2] === 'x' || m[2] === 'X';
  lines[lineIndex] = `${m[1]}[${checked ? ' ' : 'x'}]${m[3]}`;
  return lines.join('\n');
}

/** 在卡片/列表紧凑预览中把 Markdown 语法与待办复选框美化成易读纯文本。 */
export function formatCompactPreview(body: string): string {
  if (!body) return '';
  const audioHints: string[] = [];
  const textLines = body
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      if (/^!\[[^\]]*\]\(clipflow-note:\/\/[^)\s]+\)\s*$/.test(t)) return false;
      const am = t.match(/^\[([^\]]*)\]\(clipflow-audio:\/\/[^)\s]+\)\s*$/);
      if (am) {
        const meta = am[1] ?? '';
        const parts = meta.split('|');
        const label = parts[0] || '🎙 语音';
        const textSeg = parts.find((p) => p.startsWith('text='));
        const snippet = textSeg ? textSeg.slice(5).replace(/\\n/g, ' ').replace(/\\p/g, '|').replace(/\\b/g, ']') : '';
        audioHints.push(snippet ? `${label} · ${snippet}` : label);
        return false;
      }
      return true;
    })
    .map((line) => {
      const todo = line.match(TODO_LINE_RE);
      if (todo) {
        const mark = todo[2] === 'x' || todo[2] === 'X' ? '☑' : '☐';
        const clean = todo[3]!
          .trim()
          .replace(/<\/?u>/gi, '')
          .replace(/\*\*(.+?)\*\*/g, '$1')
          .replace(/__(.+?)__/g, '$1')
          .replace(/~~(.+?)~~/g, '$1')
          .replace(/\*([^*\n]+)\*/g, '$1')
          .replace(/`([^`]+)`/g, '$1');
        return `${mark} ${clean}`;
      }
      return line
        .replace(/^#{1,6}\s+/, '')
        .replace(/^>\s?/, '“')
        .replace(/[ \t]+\[[ xX]\][ \t]+/g, (m) => (m.includes('x') || m.includes('X') ? ' ☑ ' : ' ☐ '))
        .replace(/<\/?u>/gi, '')
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/__(.+?)__/g, '$1')
        .replace(/~~(.+?)~~/g, '$1')
        .replace(/\*([^*\n]+)\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1');
    });
  const joined = textLines.join('\n').trim();
  if (joined) return joined;
  return audioHints.join('\n');
}

/** 在光标处插入一条新的待办事项（`- [ ] `），并自动定位光标。 */
export function insertTodoAtCursor(
  el: HTMLTextAreaElement | null,
  currentValue: string,
  applyValue: (next: string) => void,
): void {
  if (!el) {
    const sep = currentValue && !currentValue.endsWith('\n') ? '\n' : '';
    applyValue(`${currentValue}${sep}- [ ] `);
    return;
  }
  const start = el.selectionStart ?? currentValue.length;
  const end = el.selectionEnd ?? currentValue.length;
  const lineStart = currentValue.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const lineEndRaw = currentValue.indexOf('\n', start);
  const lineEnd = lineEndRaw === -1 ? currentValue.length : lineEndRaw;
  const currentLine = currentValue.slice(lineStart, lineEnd);

  let next: string;
  let caret: number;
  if (TODO_LINE_RE.test(currentLine)) {
    // 当前行已是待办：在下一行续加新待办
    const before = currentValue.slice(0, lineEnd);
    const after = currentValue.slice(lineEnd);
    next = `${before}\n- [ ] ${after}`;
    caret = lineEnd + 7;
  } else if (currentLine.trim().length === 0) {
    const before = currentValue.slice(0, lineStart);
    const after = currentValue.slice(lineEnd);
    next = `${before}- [ ] ${after}`;
    caret = lineStart + 6;
  } else if (start === end) {
    // 把当前行直接转为待办项
    const before = currentValue.slice(0, lineStart);
    const after = currentValue.slice(lineStart);
    next = `${before}- [ ] ${after}`;
    caret = start + 6;
  } else {
    const before = currentValue.slice(0, start);
    const selected = currentValue.slice(start, end);
    const after = currentValue.slice(end);
    const wrapped = selected
      .split(/\r?\n/)
      .map((l) => (TODO_LINE_RE.test(l) ? l : `- [ ] ${l}`))
      .join('\n');
    next = `${before}${wrapped}${after}`;
    caret = start + wrapped.length;
  }

  applyValue(next);
  window.requestAnimationFrame(() => {
    el.focus();
    el.setSelectionRange(caret, caret);
  });
}

/**
 * 编辑区按回车时自动延续待办 / 无序 / 有序列表；空列表项按回车自动清除前缀退出列表。
 * 返回 `true` 表示已接管该按键事件。
 */
export function handleMarkdownEnter(
  e: React.KeyboardEvent<HTMLTextAreaElement>,
  currentValue: string,
  applyValue: (next: string) => void,
): boolean {
  if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) {
    return false;
  }
  const el = e.currentTarget;
  const start = el.selectionStart ?? 0;
  const end = el.selectionEnd ?? start;
  if (start !== end) return false;

  const lineStart = currentValue.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const lineBeforeCaret = currentValue.slice(lineStart, start);

  const todo = lineBeforeCaret.match(TODO_LINE_RE);
  if (todo) {
    e.preventDefault();
    const content = todo[3]!.trim();
    if (!content) {
      // 空待办行再按回车：退出列表
      const next = currentValue.slice(0, lineStart) + currentValue.slice(start);
      applyValue(next);
      window.requestAnimationFrame(() => el.setSelectionRange(lineStart, lineStart));
    } else {
      const insert = `\n${todo[1]}[ ] `;
      const next = currentValue.slice(0, start) + insert + currentValue.slice(start);
      const pos = start + insert.length;
      applyValue(next);
      window.requestAnimationFrame(() => el.setSelectionRange(pos, pos));
    }
    return true;
  }

  const bullet = lineBeforeCaret.match(BULLET_LINE_RE);
  if (bullet) {
    e.preventDefault();
    if (!bullet[2]!.trim()) {
      const next = currentValue.slice(0, lineStart) + currentValue.slice(start);
      applyValue(next);
      window.requestAnimationFrame(() => el.setSelectionRange(lineStart, lineStart));
    } else {
      const insert = `\n${bullet[1]}`;
      const next = currentValue.slice(0, start) + insert + currentValue.slice(start);
      const pos = start + insert.length;
      applyValue(next);
      window.requestAnimationFrame(() => el.setSelectionRange(pos, pos));
    }
    return true;
  }

  const ordered = lineBeforeCaret.match(ORDERED_LINE_RE);
  if (ordered) {
    e.preventDefault();
    if (!ordered[3]!.trim()) {
      const next = currentValue.slice(0, lineStart) + currentValue.slice(start);
      applyValue(next);
      window.requestAnimationFrame(() => el.setSelectionRange(lineStart, lineStart));
    } else {
      const nextNum = Number(ordered[2]) + 1;
      const insert = `\n${ordered[1]}${nextNum}. `;
      const next = currentValue.slice(0, start) + insert + currentValue.slice(start);
      const pos = start + insert.length;
      applyValue(next);
      window.requestAnimationFrame(() => el.setSelectionRange(pos, pos));
    }
    return true;
  }

  return false;
}
