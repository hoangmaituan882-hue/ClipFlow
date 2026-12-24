// 灵动岛待办列表提取（依赖便签纸张/色板/贴纸模型，独立于 islandData.ts 以便仅由懒加载的 TodoCalendarPanel 按需引入）。

import type { NoteItem } from '@/lib/types';
import { paperOf } from '@/views/notes/notePaper';
import { normalizeSticker } from '@/views/notes/noteStickers';
import { paletteOf } from '@/views/notes/noteTheme';

import { ISLAND_COLORS, TODO_LINE_RE, type IslandTodoItem } from './islandData';

/** 从活跃便签正文中提取可直接在灵动岛勾选的待办事项（未完成优先，最多 12 条）。 */
export function extractNoteTodos(items: NoteItem[]): IslandTodoItem[] {
  const out: IslandTodoItem[] = [];
  for (const note of items) {
    if (note.status !== 'active') continue;
    const pal = paletteOf(note.color);
    const paper = paperOf(note.appearance);
    const normSticker = normalizeSticker(note.appearance?.sticker);
    const stickerSource = normSticker?.source;
    const stickerId = normSticker?.assetId;
    const lines = note.body.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const m = TODO_LINE_RE.exec(lines[i]!);
      if (!m) continue;
      const done = m[2] !== ' ';
      const raw = (m[3] ?? '').trim();
      if (!raw) continue;
      const timeMatch = /@(\d{1,2}[:：点]\d{0,2}|\d+\s*(?:min|m|h|小时|分钟))/i.exec(raw);
      out.push({
        id: `${note.id}:${i}`,
        noteId: note.id,
        lineIndex: i,
        text: raw.replace(/@\S+\s*/g, '').trim() || raw,
        done,
        color: done ? ISLAND_COLORS.blue : ISLAND_COLORS.orange,
        paperBg: pal.bg,
        paperPattern: paper.pattern,
        stickerSource,
        stickerId,
        timeHint: timeMatch ? timeMatch[1]! : null,
      });
    }
  }
  return out.sort((a, b) => Number(a.done) - Number(b.done)).slice(0, 12);
}
