import { describe, expect, it } from 'vitest';

import type { NoteItem } from '@/lib/types';

import {
  dateGroupKeyOf,
  FOLDER_SWATCHES,
  formatHeroDate,
  formatTodaysNoteTitle,
  isDailyNoteForToday,
  swatchOfFolder,
} from './folderTheme';

function makeNote(partial: Partial<NoteItem>): NoteItem {
  return {
    revision: 1,
    id: 'n1',
    title: '',
    body: '',
    color: 'green',
    font: '',
    status: 'active',
    sortOrder: 0,
    pinned: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    archivedAt: null,
    folderId: null,
    ...partial,
  };
}

describe('folderTheme helpers', () => {
  it('resolves known folder colors and safely falls back to blue', () => {
    expect(FOLDER_SWATCHES.length).toBeGreaterThanOrEqual(7);
    expect(swatchOfFolder('coral').id).toBe('coral');
    expect(swatchOfFolder('YELLOW').id).toBe('yellow');
    expect(swatchOfFolder('unknown-color').id).toBe('blue');
    expect(swatchOfFolder(null).id).toBe('blue');
  });

  it('formats hero date and detects today daily notes across zh/en/ja', () => {
    const sample = new Date(2026, 11, 11, 10, 30, 0);
    for (const lang of ['zh-CN', 'en-US', 'ja-JP']) {
      const hero = formatHeroDate(lang, sample);
      expect(hero.weekday.length).toBeGreaterThan(0);
      expect(hero.monthDay.length).toBeGreaterThan(0);

      const title = formatTodaysNoteTitle(lang, sample);
      const todayNote = makeNote({ title, createdAt: sample.getTime() });
      expect(isDailyNoteForToday(todayNote, lang, sample)).toBe(true);

      const yesterdayNote = makeNote({
        title,
        createdAt: sample.getTime() - 86_400_000,
      });
      expect(isDailyNoteForToday(yesterdayNote, lang, sample)).toBe(false);
    }
  });

  it('groups timestamps into today, yesterday, and year-month buckets', () => {
    const now = Date.now();
    const labels = { today: '今天', yesterday: '昨天' };
    expect(dateGroupKeyOf(now, 'zh-CN', labels).key).toBe('today');
    expect(dateGroupKeyOf(now - 86_400_000, 'zh-CN', labels).key).toBe('yesterday');
    const older = new Date(2025, 4, 15).getTime();
    expect(dateGroupKeyOf(older, 'zh-CN', labels).key).toBe('2025-05');
  });
});
