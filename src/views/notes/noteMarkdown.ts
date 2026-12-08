// 便签 Markdown 与待办事项列表（- [ ] / - [x]）解析、勾选与智能回车工具。

const TODO_LINE_RE = /^(\s*[-*+]\s+)\[([ xX])\](\s*.*)$/;
const BULLET_LINE_RE = /^(\s*[-*+]\s+)(.*)$/;
const ORDERED_LINE_RE = /^(\s*)(\d+)\.\s+(.*)$/;

export interface TodoStats {
  total: number;
  done: number;
}

/** 统计便签正文中的待办事项总数与已完成数。 */
export function parseTodoStats(body: string): TodoStats {
  if (!body) return { total: 0, done: 0 };
  let total = 0;
  let done = 0;
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(TODO_LINE_RE);
    if (m) {
      total += 1;
      if (m[2] === 'x' || m[2] === 'X') done += 1;
    }
  }
  return { total, done };
}

/** 翻转第 `lineIndex` 行待办复选框的状态（`- [ ]` ↔ `- [x]`）。 */
export function toggleTodoLine(body: string, lineIndex: number): string {
  const lines = body.split(/\r?\n/);
  const target = lines[lineIndex];
  if (target === undefined) return body;
  const m = target.match(TODO_LINE_RE);
  if (!m) return body;
  const checked = m[2] === 'x' || m[2] === 'X';
  lines[lineIndex] = `${m[1]}[${checked ? ' ' : 'x'}]${m[3]}`;
  return lines.join('\n');
}

/** 在卡片/列表紧凑预览中把 Markdown 语法与待办复选框美化成易读纯文本。 */
export function formatCompactPreview(body: string): string {
  if (!body) return '';
  return body
    .split(/\r?\n/)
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
        .replace(/<\/?u>/gi, '')
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/__(.+?)__/g, '$1')
        .replace(/~~(.+?)~~/g, '$1')
        .replace(/\*([^*\n]+)\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1');
    })
    .join('\n');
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
