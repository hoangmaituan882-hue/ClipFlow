import { parseInlineTodoSegments } from './noteMarkdown';
import { indexedNoteLines } from './notePreviewModel';

export type CardContentMode = 'checklist' | 'full' | 'todos' | 'next';
export type CardDoneOrder = 'keep' | 'collapse' | 'bottom';

const BLOCK_TODO_RE = /^(\s*[-*+]\s+\[)([ xX])(\]\s*.*)$/;
const INLINE_TODO_RE = /\[([ xX])\]/g;
const IMAGE_LINE_RE = /^!\[[^\]]*\]\(clipflow-note:\/\/[^)\s]+\)\s*$/;
const AUDIO_LINE_RE = /^\[[^\]]*\]\(clipflow-audio:\/\/[^)\s]+\)\s*$/;

function isMediaLine(line: string): boolean {
  const t = line.trim();
  return IMAGE_LINE_RE.test(t) || AUDIO_LINE_RE.test(t);
}

/** 将所有待办（块级与行内）设为目标勾选态，完整保留图片、语音与非待办段落。 */
export function setAllTodosChecked(body: string, checked: boolean): string {
  const mark = checked ? 'x' : ' ';
  return body
    .split(/\r?\n/)
    .map((line) => {
      if (isMediaLine(line)) return line;
      const m = line.match(BLOCK_TODO_RE);
      if (m) return `${m[1]}${mark}${m[3]}`;
      if (parseInlineTodoSegments(line).some((s) => s.kind === 'todo')) {
        return line.replace(INLINE_TODO_RE, `[${mark}]`);
      }
      return line;
    })
    .join('\n');
}

export function completeAllTodos(body: string): string {
  return setAllTodosChecked(body, true);
}

export function resetAllTodos(body: string): string {
  return setAllTodosChecked(body, false);
}

/** 仅清除已完成块级待办行，完整保留未完成任务、图片、语音与普通正文。 */
export function clearDoneTodos(body: string): string {
  const lines = body.split(/\r?\n/);
  const kept = lines.filter((line) => {
    if (isMediaLine(line)) return true;
    const m = line.match(BLOCK_TODO_RE);
    if (m && (m[2] === 'x' || m[2] === 'X')) return false;
    return true;
  });
  return kept.join('\n');
}

export interface CardTodoEntry {
  origLineIndex: number;
  inlineIndex?: number;
  text: string;
  done: boolean;
}

/** 提取纸卡待办清单（保留原行号与行内序号，供「只看待办」「下一件事」「沉底/折叠」模式使用）。 */
export function extractCardTodos(body: string): CardTodoEntry[] {
  const out: CardTodoEntry[] = [];
  for (const { line, origIdx } of indexedNoteLines(body)) {
    const m = line.match(BLOCK_TODO_RE);
    if (m) {
      out.push({
        origLineIndex: origIdx,
        text: m[3]!.replace(/^\]\s*/, '').trim(),
        done: m[2] === 'x' || m[2] === 'X',
      });
      continue;
    }
    for (const seg of parseInlineTodoSegments(line)) {
      if (seg.kind === 'todo') {
        out.push({
          origLineIndex: origIdx,
          inlineIndex: seg.inlineIndex,
          text: seg.text.trim(),
          done: seg.done,
        });
      }
    }
  }
  return out;
}

export function orderCardTodos(
  todos: CardTodoEntry[],
  doneOrder: CardDoneOrder,
  completedExpanded = false,
): { visible: CardTodoEntry[]; collapsedDoneCount: number } {
  if (doneOrder === 'keep') {
    return { visible: todos, collapsedDoneCount: 0 };
  }
  const active = todos.filter((t) => !t.done);
  const done = todos.filter((t) => t.done);
  if (doneOrder === 'bottom') {
    return { visible: [...active, ...done], collapsedDoneCount: 0 };
  }
  if (completedExpanded) {
    return { visible: [...active, ...done], collapsedDoneCount: 0 };
  }
  return { visible: active, collapsedDoneCount: done.length };
}
