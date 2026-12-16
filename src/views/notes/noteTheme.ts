// Hold My Notes 1:1 像素级色板 + 自定义十六进制色板自适应对比度 + 自定义字体/字号工具。

import type { NoteColor, NoteFontStyle, NotePresetColor } from '@/lib/types';

export interface NotePalette {
  id: NoteColor;
  /** 卡片/编辑窗底色 */
  bg: string;
  /** 列表左侧竖条 / 状态点饱和强调色 */
  bar: string;
  /** 竖向标签条文字色 */
  tabInk: string;
  /** 正文高对比度文字色 */
  ink: string;
  /** 次级提示/占位文字色 */
  mutedInk: string;
  /** 是否偏深色底（自动切换图标/边框对比度） */
  isDark: boolean;
}

/** 严格按视频底部 5 色色盘从左到右排列 */
export const NOTE_COLOR_ORDER: NotePresetColor[] = ['yellow', 'coral', 'green', 'blue', 'purple'];

export const NOTE_PALETTES: Record<NotePresetColor, NotePalette> = {
  yellow: {
    id: 'yellow',
    bg: '#FDD765',
    bar: '#E8B325',
    tabInk: 'rgba(62, 44, 6, 0.68)',
    ink: '#1b1b1d',
    mutedInk: 'rgba(27, 27, 29, 0.5)',
    isDark: false,
  },
  coral: {
    id: 'coral',
    bg: '#FD9C7C',
    bar: '#EC714B',
    tabInk: 'rgba(68, 22, 10, 0.68)',
    ink: '#1b1b1d',
    mutedInk: 'rgba(27, 27, 29, 0.5)',
    isDark: false,
  },
  green: {
    id: 'green',
    bg: '#A8E4CE',
    bar: '#51B992',
    tabInk: 'rgba(14, 58, 42, 0.68)',
    ink: '#1b1b1d',
    mutedInk: 'rgba(27, 27, 29, 0.5)',
    isDark: false,
  },
  blue: {
    id: 'blue',
    bg: '#A7D5FD',
    bar: '#5AA4EE',
    tabInk: 'rgba(16, 44, 72, 0.68)',
    ink: '#1b1b1d',
    mutedInk: 'rgba(27, 27, 29, 0.5)',
    isDark: false,
  },
  purple: {
    id: 'purple',
    bg: '#D6C6FE',
    bar: '#9B7CF0',
    tabInk: 'rgba(42, 24, 76, 0.68)',
    ink: '#1b1b1d',
    mutedInk: 'rgba(27, 27, 29, 0.5)',
    isDark: false,
  },
};

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

export function isHexColor(color: string | undefined): color is string {
  return !!color && HEX_RE.test(color.trim());
}

function parseHexRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toHex(r: number, g: number, b: number): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`.toUpperCase();
}

export const PAPER_PRESETS = [
  { color: '#C64A3D', ink: '#FFFDF8', pattern: 'grid', name: 'tomato' },
  { color: '#2246B8', ink: '#FFFFFF', pattern: 'grid', name: 'sea' },
  { color: '#174E3D', ink: '#F7FAF7', pattern: 'dots', name: 'pine' },
  { color: '#F5E79B', ink: '#2B2112', pattern: 'ruled', name: 'cream' },
  { color: '#D5E8C5', ink: '#173123', pattern: 'grid', name: 'matcha' },
  { color: '#F1D5D1', ink: '#351F1E', pattern: 'plain', name: 'sakura' },
] as const;

export function paletteOf(color: string | undefined): NotePalette {
  if (color && color in NOTE_PALETTES) {
    return NOTE_PALETTES[color as NotePresetColor];
  }
  if (isHexColor(color)) {
    const hex = color.trim().toUpperCase();
    const [r, g, b] = parseHexRgb(hex);
    const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const isDark = luma < 0.46;
    // 深色底提亮强调条，浅色底压深强调条
    const bar = isDark ? toHex(r + 48, g + 48, b + 48) : toHex(r * 0.78, g * 0.78, b * 0.78);
    return {
      id: hex,
      bg: hex,
      bar,
      tabInk: isDark ? 'rgba(255, 255, 255, 0.76)' : 'rgba(24, 24, 28, 0.68)',
      ink: PAPER_PRESETS.find((p) => p.color === hex)?.ink ?? (isDark ? '#F5F5F7' : '#1b1b1d'),
      mutedInk: isDark ? 'rgba(245, 245, 247, 0.62)' : 'rgba(27, 27, 29, 0.5)',
      isDark,
    };
  }
  return NOTE_PALETTES.green;
}

/** 合并 5 枚预设色与用户自定义色板（去重，最多保留 6 枚自定义色） */
export function buildPaletteList(customPalette?: string[]): NoteColor[] {
  const out: NoteColor[] = [...NOTE_COLOR_ORDER];
  if (!customPalette?.length) return out;
  for (const hex of customPalette) {
    if (isHexColor(hex)) {
      const norm = hex.trim().toUpperCase();
      if (!out.includes(norm)) out.push(norm);
    }
  }
  return out;
}

export type NoteFontCategory = 'handwriting' | 'mono' | 'editorial';
export type NoteFontWeightSupport = 'variable' | 'multi' | 'single';

export interface NoteFontPreset {
  id: string;
  label: string;
  /** 本地化显示键（设置页优先使用） */
  labelKey?: string;
  css: string;
  /** 是否内置离线字体（在设置页字体卡片中展示） */
  bundled?: boolean;
  /** 对应全局 NoteFontStyle 键 */
  globalStyle?: NoteFontStyle;
  category: NoteFontCategory;
  weightSupport: NoteFontWeightSupport;
  minWeight: number;
  maxWeight: number;
  recommendedWeight: number;
  /** 多档实字重（multi 模式） */
  weights?: number[];
}

/** 常用字重快捷档位 */
export const NOTE_WEIGHT_PRESETS = [200, 300, 400, 500, 600, 700, 800] as const;

/** 单条便签与全局可选字体列表（"" 表示跟随全局默认字体；亦可直接填任意系统字体家族名） */
export const NOTE_FONT_PRESETS: NoteFontPreset[] = [
  {
    id: 'yozai',
    label: 'Yozai',
    labelKey: 'settings.notes.fontYozai',
    css: 'var(--hmn-font-yozai)',
    bundled: true,
    globalStyle: 'yozai',
    category: 'handwriting',
    weightSupport: 'single',
    minWeight: 300,
    maxWeight: 700,
    recommendedWeight: 400,
  },
  {
    id: 'pinru',
    label: '品如手写体',
    labelKey: 'settings.notes.fontPinru',
    css: 'var(--hmn-font-pinru)',
    bundled: true,
    globalStyle: 'pinru',
    category: 'handwriting',
    weightSupport: 'single',
    minWeight: 300,
    maxWeight: 700,
    recommendedWeight: 400,
  },
  {
    id: 'allseto',
    label: '全濑体',
    labelKey: 'settings.notes.fontAllseto',
    css: 'var(--hmn-font-allseto)',
    bundled: true,
    globalStyle: 'allseto',
    category: 'handwriting',
    weightSupport: 'single',
    minWeight: 300,
    maxWeight: 700,
    recommendedWeight: 400,
  },
  {
    id: 'zhushi',
    label: '杨任东竹石体',
    labelKey: 'settings.notes.fontZhushi',
    css: 'var(--hmn-font-zhushi)',
    bundled: true,
    globalStyle: 'zhushi',
    category: 'handwriting',
    weightSupport: 'multi',
    minWeight: 200,
    maxWeight: 800,
    recommendedWeight: 600,
    weights: [200, 300, 400, 500, 600, 700, 800],
  },
  {
    id: 'wenkai',
    label: 'LXGW WenKai',
    labelKey: 'settings.notes.fontWenkai',
    css: 'var(--hmn-font-wenkai)',
    bundled: true,
    globalStyle: 'wenkai',
    category: 'editorial',
    weightSupport: 'single',
    minWeight: 300,
    maxWeight: 700,
    recommendedWeight: 400,
  },
  {
    id: 'clawd-mono',
    label: 'Clawd Mono',
    labelKey: 'settings.notes.fontClawdMono',
    css: 'var(--hmn-font-clawd-mono)',
    bundled: true,
    globalStyle: 'clawd-mono',
    category: 'mono',
    weightSupport: 'variable',
    minWeight: 100,
    maxWeight: 800,
    recommendedWeight: 400,
  },
  {
    id: 'sans',
    label: 'Helvetica',
    labelKey: 'settings.notes.fontSans',
    css: "'Helvetica Neue', Helvetica, var(--hmn-font-sans)",
    bundled: false,
    globalStyle: 'sans',
    category: 'editorial',
    weightSupport: 'multi',
    minWeight: 300,
    maxWeight: 700,
    recommendedWeight: 400,
    weights: [300, 400, 500, 600, 700],
  },
  {
    id: 'serif',
    label: 'Georgia',
    css: "Georgia, 'Noto Serif SC', 'Songti SC', serif",
    category: 'editorial',
    weightSupport: 'single',
    minWeight: 400,
    maxWeight: 700,
    recommendedWeight: 400,
  },
  {
    id: 'mono',
    label: 'Cascadia Code',
    css: "'Cascadia Code', 'JetBrains Mono', ui-monospace, Consolas, monospace",
    category: 'mono',
    weightSupport: 'multi',
    minWeight: 300,
    maxWeight: 700,
    recommendedWeight: 400,
    weights: [300, 400, 500, 600, 700],
  },
  {
    id: 'segoe-print',
    label: 'Segoe Print',
    css: "'Segoe Print', 'Comic Neue', var(--hmn-font-yozai)",
    category: 'handwriting',
    weightSupport: 'single',
    minWeight: 400,
    maxWeight: 700,
    recommendedWeight: 400,
  },
  {
    id: 'klee',
    label: 'Klee One',
    css: "'Klee One', 'Yu Mincho', var(--hmn-font-wenkai)",
    category: 'handwriting',
    weightSupport: 'single',
    minWeight: 400,
    maxWeight: 600,
    recommendedWeight: 400,
  },
];

export function getNoteFontPreset(idOrStyle: string | undefined): NoteFontPreset | undefined {
  const norm = idOrStyle?.trim().toLowerCase();
  if (!norm) return undefined;
  return NOTE_FONT_PRESETS.find((p) => p.id === norm);
}

export function noteBodyFont(style: NoteFontStyle | undefined, customFont?: string): string {
  switch (style) {
    case 'wenkai':
      return 'var(--hmn-font-wenkai)';
    case 'clawd-mono':
      return 'var(--hmn-font-clawd-mono)';
    case 'pinru':
      return 'var(--hmn-font-pinru)';
    case 'allseto':
      return 'var(--hmn-font-allseto)';
    case 'zhushi':
      return 'var(--hmn-font-zhushi)';
    case 'sans':
      return 'var(--hmn-font-sans)';
    case 'custom': {
      const cleaned = customFont?.trim().replace(/['";{}]/g, '');
      return cleaned ? `'${cleaned}', var(--hmn-font-yozai)` : 'var(--hmn-font-yozai)';
    }
    default:
      return 'var(--hmn-font-yozai)';
  }
}

/** 解析单条便签的实际生效字体（优先单条自定义 `noteFont`，为空时回退到全局默认字体）。 */
export function resolveNoteFont(
  noteFont: string | undefined,
  globalStyle: NoteFontStyle | undefined,
  globalCustom?: string,
): string {
  const raw = noteFont?.trim() ?? '';
  if (!raw) return noteBodyFont(globalStyle, globalCustom);
  const preset = NOTE_FONT_PRESETS.find((p) => p.id === raw.toLowerCase());
  if (preset) return preset.css;
  const cleaned = raw.replace(/['";{}]/g, '');
  return cleaned ? `'${cleaned}', var(--hmn-font-yozai)` : noteBodyFont(globalStyle, globalCustom);
}

/** 获取单条便签当前字体的紧凑展示名称（供格式栏字体下拉按钮显示）。 */
export function noteFontDisplayName(
  noteFont: string | undefined,
  globalStyle: NoteFontStyle | undefined,
  globalCustom?: string,
): string {
  const raw = noteFont?.trim() ?? '';
  if (!raw) {
    if (globalStyle === 'custom' && globalCustom?.trim()) return globalCustom.trim();
    const match = NOTE_FONT_PRESETS.find((p) => p.id === (globalStyle ?? 'yozai'));
    return match?.label ?? 'Yozai';
  }
  const preset = NOTE_FONT_PRESETS.find((p) => p.id === raw.toLowerCase());
  return preset ? preset.label : raw;
}

export function noteBodySizePx(size: number | undefined): number {
  if (typeof size !== 'number' || !Number.isFinite(size)) return 17;
  return Math.max(13, Math.min(24, Math.round(size)));
}

export function noteBodyWeight(weight: number | undefined): number {
  if (typeof weight !== 'number' || !Number.isFinite(weight)) return 400;
  return Math.max(100, Math.min(800, Math.round(weight)));
}

const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;

/**
 * 边缘标签文字：
 * - 纯英文/数字走视频原版风格：大写截断（如 SIDE-PRO / GROCERI / OFFICE / HOLD）
 * - 含中文/日文假名：截取前 5 个字符，清晰易认
 */
export function formatTabLabel(title: string, body: string): { text: string; cjk: boolean } {
  const source = title.trim() || body.trim().split(/\r?\n/)[0]?.trim() || 'NOTE';
  const stripped = source.replace(/^#{1,6}\s+/, '').replace(/^[-*•]\s*(\[[ xX]\]\s*)?/, '');
  if (CJK_RE.test(stripped)) {
    const chars = Array.from(stripped.replace(/\s+/g, '')).slice(0, 5).join('');
    return { text: chars || '便签', cjk: true };
  }
  const words = stripped.split(/\s+/).filter(Boolean);
  const pick = words.length > 1 && words[0]!.length >= 3 && words[0]!.length <= 6 ? words[0]! : stripped;
  const upper = pick.slice(0, 8).toUpperCase();
  return { text: upper || 'NOTE', cjk: false };
}

export function formatRelativeCompact(ms: number, isZh: boolean): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return isZh ? '刚刚' : 'now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return isZh ? `${mins}分钟` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return isZh ? `${hours}小时` : `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return isZh ? `${days}天` : `${days}d`;
  const months = Math.floor(days / 30);
  return isZh ? `${months}月` : `${months}mo`;
}

export function formatEditedStamp(ms: number, isZh: boolean): string {
  const d = new Date(ms);
  if (isZh) {
    return `${d.getMonth() + 1}月${d.getDate()}日 编辑`;
  }
  const mon = d.toLocaleString('en-US', { month: 'short' });
  return `edited ${d.getDate()} ${mon}`;
}

export function formatCreatedUpdated(createdAt: number, updatedAt: number, isZh: boolean): string {
  const d = new Date(createdAt);
  const rel = formatRelativeCompact(updatedAt, isZh);
  if (isZh) {
    const dateStr = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
    return `创建于 ${dateStr} · ${rel === '刚刚' ? '刚刚更新' : `${rel}前更新`}`;
  }
  const mon = d.toLocaleString('en-US', { month: 'short' });
  const dateStr = `${d.getDate()} ${mon} ${d.getFullYear()}`;
  return `Created ${dateStr} · Updated ${rel === 'now' ? 'just now' : `${rel} ago`}`;
}
