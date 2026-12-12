// 精装笔记本封面漆面色盘、暖象牙/深炭黑卡片边框联动与日期分组工具。

import type { NoteColor, NoteItem } from '@/lib/types';

export type FolderPresetId = 'coral' | 'blue' | 'rose' | 'yellow' | 'green' | 'purple' | 'slate';

export interface FolderSwatch {
  id: FolderPresetId;
  /** 精装封面主梯度（浅色模式） */
  coverBg: string;
  /** 精装封面主梯度（深色模式低饱和釉面） */
  coverBgDark: string;
  /** 封面文字颜色（浅色模式） */
  coverInk: string;
  /** 封面文字颜色（深色模式） */
  coverInkDark: string;
  /** 封面环境底影色 */
  shadow: string;
  /** 卡片极细色彩记忆边（浅色模式） */
  cardBorder: string;
  /** 卡片极细色彩记忆边（深色模式） */
  cardBorderDark: string;
  /** 卡片左下角淡色所属胶囊背景（浅色） */
  pillBg: string;
  /** 卡片左下角淡色所属胶囊背景（深色） */
  pillBgDark: string;
  /** 胶囊/圆点强调色 */
  accent: string;
  /** 在此笔记本新建便签时的默认边缘贴纸纸色 */
  defaultNoteColor: NoteColor;
}

export const FOLDER_SWATCHES: FolderSwatch[] = [
  {
    id: 'coral',
    coverBg: 'linear-gradient(175deg, #ffa07a 0%, #f77852 46%, #ea623b 100%)',
    coverBgDark: 'linear-gradient(175deg, #d46949 0%, #b54b2f 52%, #923720 100%)',
    coverInk: '#ffffff',
    coverInkDark: '#fff6f3',
    shadow: 'rgba(235, 98, 59, 0.36)',
    cardBorder: 'rgba(241, 108, 68, 0.72)',
    cardBorderDark: 'rgba(255, 134, 98, 0.62)',
    pillBg: 'rgba(241, 108, 68, 0.12)',
    pillBgDark: 'rgba(255, 134, 98, 0.16)',
    accent: '#e85d38',
    defaultNoteColor: 'coral',
  },
  {
    id: 'blue',
    coverBg: 'linear-gradient(175deg, #74a8ff 0%, #4d88f7 46%, #3470eb 100%)',
    coverBgDark: 'linear-gradient(175deg, #4479de 0%, #2f5ec0 52%, #23499c 100%)',
    coverInk: '#ffffff',
    coverInkDark: '#f2f6ff',
    shadow: 'rgba(52, 112, 235, 0.36)',
    cardBorder: 'rgba(62, 124, 246, 0.72)',
    cardBorderDark: 'rgba(108, 162, 255, 0.62)',
    pillBg: 'rgba(56, 120, 244, 0.11)',
    pillBgDark: 'rgba(108, 162, 255, 0.16)',
    accent: '#3474f0',
    defaultNoteColor: 'blue',
  },
  {
    id: 'rose',
    coverBg: 'linear-gradient(175deg, #f97cb0 0%, #ed5594 46%, #dc3d7f 100%)',
    coverBgDark: 'linear-gradient(175deg, #cb5484 0%, #a83c69 52%, #862c52 100%)',
    coverInk: '#ffffff',
    coverInkDark: '#fff4f8',
    shadow: 'rgba(220, 61, 127, 0.34)',
    cardBorder: 'rgba(232, 74, 138, 0.68)',
    cardBorderDark: 'rgba(255, 126, 178, 0.6)',
    pillBg: 'rgba(232, 74, 138, 0.11)',
    pillBgDark: 'rgba(255, 126, 178, 0.16)',
    accent: '#de3f81',
    defaultNoteColor: 'coral',
  },
  {
    id: 'yellow',
    coverBg: 'linear-gradient(175deg, #f3dc84 0%, #e7c655 46%, #dbb334 100%)',
    coverBgDark: 'linear-gradient(175deg, #cca534 0%, #aa8520 52%, #8a6914 100%)',
    coverInk: '#4a3606',
    coverInkDark: '#fff8dc',
    shadow: 'rgba(219, 179, 52, 0.36)',
    cardBorder: 'rgba(226, 184, 52, 0.82)',
    cardBorderDark: 'rgba(242, 202, 82, 0.64)',
    pillBg: 'rgba(226, 178, 34, 0.16)',
    pillBgDark: 'rgba(242, 202, 82, 0.16)',
    accent: '#c48f0c',
    defaultNoteColor: 'yellow',
  },
  {
    id: 'green',
    coverBg: 'linear-gradient(175deg, #74cf93 0%, #52b875 46%, #3da360 100%)',
    coverBgDark: 'linear-gradient(175deg, #3ba363 0%, #2c844e 52%, #20683c 100%)',
    coverInk: '#ffffff',
    coverInkDark: '#f0fff6',
    shadow: 'rgba(61, 163, 96, 0.34)',
    cardBorder: 'rgba(66, 172, 102, 0.7)',
    cardBorderDark: 'rgba(98, 212, 142, 0.6)',
    pillBg: 'rgba(56, 164, 94, 0.12)',
    pillBgDark: 'rgba(98, 212, 142, 0.16)',
    accent: '#2f9e57',
    defaultNoteColor: 'green',
  },
  {
    id: 'purple',
    coverBg: 'linear-gradient(175deg, #b894ff 0%, #986cf5 46%, #7f4fe6 100%)',
    coverBgDark: 'linear-gradient(175deg, #8664ce 0%, #6a49b0 52%, #52358f 100%)',
    coverInk: '#ffffff',
    coverInkDark: '#f7f3ff',
    shadow: 'rgba(127, 79, 230, 0.34)',
    cardBorder: 'rgba(142, 98, 240, 0.68)',
    cardBorderDark: 'rgba(178, 144, 255, 0.6)',
    pillBg: 'rgba(136, 90, 236, 0.12)',
    pillBgDark: 'rgba(178, 144, 255, 0.16)',
    accent: '#7f4fe6',
    defaultNoteColor: 'purple',
  },
  {
    id: 'slate',
    coverBg: 'linear-gradient(175deg, #7d8594 0%, #5e6674 46%, #474e5a 100%)',
    coverBgDark: 'linear-gradient(175deg, #626975 0%, #4b515c 52%, #373c45 100%)',
    coverInk: '#ffffff',
    coverInkDark: '#f3f4f6',
    shadow: 'rgba(71, 78, 90, 0.32)',
    cardBorder: 'rgba(104, 112, 126, 0.56)',
    cardBorderDark: 'rgba(164, 172, 186, 0.5)',
    pillBg: 'rgba(96, 104, 118, 0.12)',
    pillBgDark: 'rgba(164, 172, 186, 0.16)',
    accent: '#5c6472',
    defaultNoteColor: 'green',
  },
];

export function swatchOfFolder(color?: string | null): FolderSwatch {
  const key = (color ?? 'blue').trim().toLowerCase();
  return FOLDER_SWATCHES.find((s) => s.id === key) ?? FOLDER_SWATCHES[1]!;
}

/** 格式化首页大标题日期：星期（粗黑）+ 月日（浅灰），适配中/日/英三语 */
export function formatHeroDate(lang: string, now = new Date()): { weekday: string; monthDay: string } {
  const locale = lang.startsWith('ja') ? 'ja-JP' : lang.startsWith('en') ? 'en-US' : 'zh-CN';
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(now);
  const monthDay = new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric' }).format(now);
  return { weekday, monthDay };
}

/** 今日笔记的规范标题（如 "12月11日 · 星期五" / "December 11"） */
export function formatTodaysNoteTitle(lang: string, now = new Date()): string {
  const { weekday, monthDay } = formatHeroDate(lang, now);
  if (lang.startsWith('en')) return `${monthDay} · ${weekday}`;
  return `${monthDay} ${weekday}`;
}

/** 判断某条便签是否是今天创建的“今日笔记” */
export function isDailyNoteForToday(note: NoteItem, lang: string, now = new Date()): boolean {
  const d = new Date(note.createdAt);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (!sameDay) return false;
  const expected = formatTodaysNoteTitle(lang, now);
  const { monthDay } = formatHeroDate(lang, now);
  const t = note.title.trim();
  return t === expected || t.startsWith(monthDay);
}

/** 侧栏「按日期分组」的分组键与显示标签 */
export function dateGroupKeyOf(
  ts: number,
  lang: string,
  labels: { today: string; yesterday: string },
): { key: string; label: string } {
  const now = new Date();
  const d = new Date(ts);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  if (ts >= startOfToday) return { key: 'today', label: labels.today };
  if (ts >= startOfYesterday) return { key: 'yesterday', label: labels.yesterday };
  const ymKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  const locale = lang.startsWith('ja') ? 'ja-JP' : lang.startsWith('en') ? 'en-US' : 'zh-CN';
  const label = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long' }).format(d);
  return { key: ymKey, label };
}

/** 侧栏摘要列表的紧凑时间（今天显示 14:32，非今天显示 12/10） */
export function formatCompactStamp(ts: number): string {
  const now = new Date();
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
