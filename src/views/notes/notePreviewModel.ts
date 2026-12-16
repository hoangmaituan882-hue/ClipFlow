import { parseInlineTodoSegments } from './noteMarkdown';

const MEDIA = /^(?:!\[[^\]]*\]\(clipflow-note:\/\/[^)\s]+\)|\[[^\]]*\]\(clipflow-audio:\/\/[^)\s]+\))$/;
const TASK = /^\s*[-*+]\s+\[([ xX])\]\s*(.*)$/;

export function indexedNoteLines(body: string) {
  return body.split(/\r?\n/).map((line, origIdx) => ({ line, origIdx }))
    .filter(({ line }) => !MEDIA.test(line.trim()));
}

export function previewLines(body: string, limit: number) {
  const rows: Array<{
    lineIndex: number;
    inlineIndex?: number;
    kind: 'todo' | 'bullet' | 'text';
    checked?: boolean;
    text: string;
  }> = [];
  for (const { line, origIdx: lineIndex } of indexedNoteLines(body)) {
    if (rows.length >= limit) break;
    const task = line.match(TASK);
    if (task) {
      rows.push({ lineIndex, kind: 'todo', checked: task[1] !== ' ', text: task[2]!.trim() });
      continue;
    }
    for (const part of parseInlineTodoSegments(line)) {
      if (rows.length >= limit) break;
      if (part.kind === 'todo') {
        rows.push({ lineIndex, inlineIndex: part.inlineIndex, kind: 'todo', checked: part.done, text: part.text });
        continue;
      }
      const clean = part.text.replace(/!\[[^\]]*\]\(clipflow-note:\/\/[^)\s]+\)/g, '').trim();
      if (!clean) continue;
      const bullet = clean.match(/^[-*+]\s+(.*)$/);
      const text = (bullet?.[1] ?? clean).replace(/^#{1,3}\s+/, '').replace(/\*\*|__|~~|`/g, '');
      rows.push({ lineIndex, kind: bullet ? 'bullet' : 'text', text });
    }
  }
  return rows;
}
