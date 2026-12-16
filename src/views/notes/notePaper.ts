import type { CSSProperties } from 'react';
import type { NoteAppearance, NoteColor, NoteItem } from '@/lib/types';
import { isHexColor, noteBodySizePx, noteBodyWeight, paletteOf } from './noteTheme';

export type PaperStyle = Pick<NoteItem, 'color' | 'font' | 'appearance'>;
export const patterns = ['plain', 'grid', 'ruled', 'dots', 'fiber'] as const;
export type Pattern = (typeof patterns)[number];

export interface CopiedNoteStyle {
  color: NoteColor;
  font: string;
  appearance: NoteAppearance;
}

const COPIED_STYLE_KEY = 'clipflow:note-copied-style';

export function paperOf(appearance?: NoteAppearance) {
  const paper = appearance?.version === 1 ? appearance.paper : undefined;
  return {
    pattern: paper && patterns.includes(paper.pattern) ? paper.pattern : ('plain' as Pattern),
    intensity:
      paper && Number.isFinite(paper.intensity)
        ? Math.min(1, Math.max(0.15, paper.intensity))
        : 0.55,
  };
}

export function resolveNoteTypography(
  appearance: NoteAppearance | undefined,
  globalFontSize: number | undefined,
  globalFontWeight: number | undefined,
) {
  const typo = appearance?.version === 1 ? appearance.typography : undefined;
  const hasCustomSize = typeof typo?.fontSize === 'number' && Number.isFinite(typo.fontSize);
  const hasCustomWeight = typeof typo?.fontWeight === 'number' && Number.isFinite(typo.fontWeight);
  const fontSize = noteBodySizePx(hasCustomSize ? typo?.fontSize : globalFontSize);
  const fontWeight = noteBodyWeight(hasCustomWeight ? typo?.fontWeight : globalFontWeight);
  const lineHeight =
    typeof typo?.lineHeight === 'number' && Number.isFinite(typo.lineHeight)
      ? Math.max(1.25, Math.min(2.1, typo.lineHeight))
      : 1.6;
  return { fontSize, fontWeight, lineHeight, hasCustomSize, hasCustomWeight };
}

export function paperStyle(note: PaperStyle, size = 17): CSSProperties {
  const palette = paletteOf(note.color);
  const { bg, isDark } = palette;
  const typo = note.appearance?.version === 1 ? note.appearance.typography : undefined;
  const ink =
    typo?.inkMode === 'custom' && isHexColor(typo.inkColor)
      ? typo.inkColor.trim().toUpperCase()
      : palette.ink;
  const { pattern, intensity } = paperOf(note.appearance);
  // Darken the lines on tomato paper to protect the small contrast margin.
  const color = isDark && bg !== '#C64A3D' ? '255 255 255' : '0 0 0';
  const line = `rgb(${color} / ${intensity * 0.115})`;
  const rule = (angle: number) => `linear-gradient(${angle}deg, ${line} 1px, transparent 1px)`;
  const texture: Record<Pattern, [string, string]> = {
    plain: ['none', 'auto'],
    grid: [`${rule(0)}, ${rule(90)}`, '18px 18px'],
    ruled: [rule(0), `100% ${Math.round(size * 1.6 * 10) / 10}px`],
    dots: [`radial-gradient(${line} 1px, transparent 1.25px)`, '16px 16px'],
    fiber: [`${rule(19)}, ${rule(132)}`, '11px 3px, 5px 13px'],
  };
  const [backgroundImage, backgroundSize] = texture[pattern];
  return {
    backgroundColor: bg,
    backgroundImage,
    backgroundSize,
    color: ink,
    '--hmn-paper-bg': bg,
    '--hmn-paper-ink': ink,
    '--ns-ink': ink,
    '--ns-ink-secondary': ink,
    '--ns-ink-muted': `color-mix(in srgb, ${ink} 72%, transparent)`,
  } as CSSProperties;
}

export function withPaperPattern(
  appearance: NoteAppearance | undefined,
  pattern: Pattern,
  intensity?: number,
): NoteAppearance {
  const prev = paperOf(appearance);
  const nextIntensity =
    typeof intensity === 'number' && Number.isFinite(intensity)
      ? Math.min(1, Math.max(0.15, intensity))
      : prev.intensity;
  const base: NoteAppearance = appearance?.version === 1 ? { ...appearance } : { version: 1 };
  return {
    ...base,
    version: 1,
    paper: { pattern, intensity: nextIntensity },
  };
}

export function withTypographyPatch(
  appearance: NoteAppearance | undefined,
  patch: Partial<NonNullable<NoteAppearance['typography']>> | null,
): NoteAppearance {
  const base: NoteAppearance = appearance?.version === 1 ? { ...appearance } : { version: 1 };
  if (patch === null) {
    const next = { ...base };
    delete next.typography;
    return next;
  }
  const merged = { ...(base.typography ?? {}), ...patch };
  if (merged.fontSize === undefined) delete merged.fontSize;
  if (merged.fontWeight === undefined) delete merged.fontWeight;
  if (merged.lineHeight === undefined) delete merged.lineHeight;
  if (merged.inkColor === undefined) delete merged.inkColor;
  if (merged.inkMode === undefined) delete merged.inkMode;
  if (Object.keys(merged).length === 0) {
    const next = { ...base };
    delete next.typography;
    return next;
  }
  return { ...base, version: 1, typography: merged };
}

export function saveCopiedNoteStyle(style: CopiedNoteStyle): void {
  try {
    localStorage.setItem(COPIED_STYLE_KEY, JSON.stringify(style));
  } catch {
    // ignore storage quota errors
  }
}

export function loadCopiedNoteStyle(): CopiedNoteStyle | null {
  try {
    const raw = localStorage.getItem(COPIED_STYLE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CopiedNoteStyle>;
    if (typeof parsed.color !== 'string' || typeof parsed.font !== 'string') return null;
    const appearance: NoteAppearance =
      parsed.appearance && parsed.appearance.version === 1 ? parsed.appearance : { version: 1 };
    return { color: parsed.color, font: parsed.font, appearance };
  } catch {
    return null;
  }
}
