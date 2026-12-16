import type { NoteAppearance, NoteStickerConfig, NoteStickerFrame } from '@/lib/types';

export type StickerCategory = 'food' | 'pet' | 'drink' | 'work' | 'study' | 'travel' | 'spark';

export interface BuiltinSticker {
  id: string;
  category: StickerCategory;
  viewBox: string;
  /** 纯手绘风格轻量 SVG 内嵌标记（总计 24 枚，源码 < 18KB） */
  svg: string;
}

export const STICKER_CATEGORIES: readonly StickerCategory[] = [
  'food',
  'pet',
  'drink',
  'work',
  'study',
  'travel',
  'spark',
] as const;

export const BUILTIN_STICKERS: readonly BuiltinSticker[] = [
  // 生活 / 食物
  {
    id: 'dumpling',
    category: 'food',
    viewBox: '0 0 64 64',
    svg: '<path d="M10 39c0-13 10-22 22-22s22 9 22 22c0 6-5 10-22 10S10 45 10 39z" fill="#FFF4DE" stroke="#473325" stroke-width="2.6" stroke-linejoin="round"/><path d="M16 32c3-5 7-7 10-7m0 0c2-3 5-4 6-4s4 1 6 4m0 0c3 0 7 2 10 7" fill="none" stroke="#C89B6E" stroke-width="2.4" stroke-linecap="round"/><circle cx="25" cy="39" r="2" fill="#473325"/><circle cx="39" cy="39" r="2" fill="#473325"/><path d="M29 42.5c1.8 1.8 4.2 1.8 6 0" fill="none" stroke="#473325" stroke-width="2" stroke-linecap="round"/><circle cx="20.5" cy="41.5" r="2.5" fill="#F6A6A1" opacity=".7"/><circle cx="43.5" cy="41.5" r="2.5" fill="#F6A6A1" opacity=".7"/>',
  },
  {
    id: 'ramen',
    category: 'food',
    viewBox: '0 0 64 64',
    svg: '<path d="M12 31h40c0 12-8 20-20 20S12 43 12 31z" fill="#E45A48" stroke="#3B241E" stroke-width="2.6" stroke-linejoin="round"/><path d="M14 31c4-5 11-8 18-8s14 3 18 8" fill="#FBE094" stroke="#3B241E" stroke-width="2.4"/><path d="M22 14v12m8-14v13m10-9l10-6" stroke="#8C5835" stroke-width="2.6" stroke-linecap="round"/><circle cx="39" cy="27" r="4.5" fill="#FFFDF8" stroke="#3B241E" stroke-width="2"/><circle cx="39" cy="27" r="2" fill="#F59E2D"/><path d="M20 40h24" stroke="#F8D27D" stroke-width="2.2" stroke-linecap="round"/>',
  },
  {
    id: 'croissant',
    category: 'food',
    viewBox: '0 0 64 64',
    svg: '<path d="M11 40c2-11 11-19 21-19s19 8 21 19c-4 5-10 6-14 2-4 3-10 3-14 0-4 4-10 3-14-2z" fill="#E8A44F" stroke="#4A2E14" stroke-width="2.6" stroke-linejoin="round"/><path d="M24 23c-2 6-2 13 1 18m15-18c2 6 2 13-1 18" fill="none" stroke="#4A2E14" stroke-width="2.2" stroke-linecap="round"/><path d="M29 27c2-1 4-1 6 0" fill="none" stroke="#FFF2D2" stroke-width="2.4" stroke-linecap="round"/>',
  },
  {
    id: 'strawberry',
    category: 'food',
    viewBox: '0 0 64 64',
    svg: '<path d="M32 54c-11-4-19-16-17-27 1-7 8-11 17-10 9-1 16 3 17 10 2 11-6 23-17 27z" fill="#E64B50" stroke="#421C1E" stroke-width="2.6" stroke-linejoin="round"/><path d="M22 18l10 5 10-5-5-6-5 3-5-3-5 6z" fill="#59A85B" stroke="#244726" stroke-width="2.2" stroke-linejoin="round"/><circle cx="25" cy="30" r="1.4" fill="#FFE6A3"/><circle cx="34" cy="28" r="1.4" fill="#FFE6A3"/><circle cx="39" cy="35" r="1.4" fill="#FFE6A3"/><circle cx="28" cy="40" r="1.4" fill="#FFE6A3"/><circle cx="34" cy="45" r="1.4" fill="#FFE6A3"/>',
  },
  // 宠物
  {
    id: 'cat-nap',
    category: 'pet',
    viewBox: '0 0 64 64',
    svg: '<path d="M13 42c0-11 9-19 20-19 10 0 18 7 18 17 0 6-5 10-18 10H20c-4 0-7-3-7-8z" fill="#F4C28C" stroke="#422B1E" stroke-width="2.6" stroke-linejoin="round"/><path d="M17 29l2-11 9 7m8-2l8-6 2 10" fill="#F4C28C" stroke="#422B1E" stroke-width="2.6" stroke-linejoin="round"/><path d="M22 36c2 1.8 4 1.8 6 0m8 0c2 1.8 4 1.8 6 0" fill="none" stroke="#422B1E" stroke-width="2.2" stroke-linecap="round"/><path d="M30 40l2 1.6L34 40" fill="none" stroke="#D96B6B" stroke-width="2" stroke-linecap="round"/><path d="M47 45c6 0 8-4 6-8" fill="none" stroke="#422B1E" stroke-width="2.6" stroke-linecap="round"/>',
  },
  {
    id: 'paw',
    category: 'pet',
    viewBox: '0 0 64 64',
    svg: '<path d="M32 31c-8 0-14 6-13 13 1 5 6 7 13 6 7 1 12-1 13-6 1-7-5-13-13-13z" fill="#F5A6B4" stroke="#4B2830" stroke-width="2.5"/><ellipse cx="17" cy="28" rx="4.8" ry="6.2" transform="rotate(-18 17 28)" fill="#F5A6B4" stroke="#4B2830" stroke-width="2.4"/><ellipse cx="27" cy="20" rx="4.8" ry="6.4" transform="rotate(-6 27 20)" fill="#F5A6B4" stroke="#4B2830" stroke-width="2.4"/><ellipse cx="38" cy="20" rx="4.8" ry="6.4" transform="rotate(6 38 20)" fill="#F5A6B4" stroke="#4B2830" stroke-width="2.4"/><ellipse cx="47" cy="28" rx="4.8" ry="6.2" transform="rotate(18 47 28)" fill="#F5A6B4" stroke="#4B2830" stroke-width="2.4"/>',
  },
  {
    id: 'shiba',
    category: 'pet',
    viewBox: '0 0 64 64',
    svg: '<path d="M16 26l4-13 10 8h4l10-8 4 13c3 5 3 13-2 18-4 5-10 7-14 7s-10-2-14-7c-5-5-5-13-2-18z" fill="#E39A4A" stroke="#452A14" stroke-width="2.6" stroke-linejoin="round"/><path d="M18 37c4-3 9-4 14-1 5-3 10-2 14 1-1 7-6 13-14 13s-13-6-14-13z" fill="#FFF7EB"/><circle cx="24.5" cy="33" r="2.1" fill="#452A14"/><circle cx="39.5" cy="33" r="2.1" fill="#452A14"/><ellipse cx="32" cy="38.5" rx="3" ry="2.2" fill="#452A14"/><path d="M29 42.5c1.5 1.8 4.5 1.8 6 0" fill="none" stroke="#452A14" stroke-width="2" stroke-linecap="round"/>',
  },
  {
    id: 'bunny',
    category: 'pet',
    viewBox: '0 0 64 64',
    svg: '<ellipse cx="24" cy="21" rx="5.5" ry="12" transform="rotate(-8 24 21)" fill="#FFFDF9" stroke="#4A3F3A" stroke-width="2.5"/><ellipse cx="40" cy="21" rx="5.5" ry="12" transform="rotate(8 40 21)" fill="#FFFDF9" stroke="#4A3F3A" stroke-width="2.5"/><ellipse cx="24" cy="21" rx="2.3" ry="7" transform="rotate(-8 24 21)" fill="#F8C2CE"/><ellipse cx="40" cy="21" rx="2.3" ry="7" transform="rotate(8 40 21)" fill="#F8C2CE"/><circle cx="32" cy="40" r="14" fill="#FFFDF9" stroke="#4A3F3A" stroke-width="2.5"/><circle cx="26.5" cy="39" r="2" fill="#4A3F3A"/><circle cx="37.5" cy="39" r="2" fill="#4A3F3A"/><path d="M30 43c1 1.4 3 1.4 4 0" fill="none" stroke="#E07C8D" stroke-width="2" stroke-linecap="round"/>',
  },
  // 咖啡 / 饮品
  {
    id: 'latte',
    category: 'drink',
    viewBox: '0 0 64 64',
    svg: '<path d="M16 25h26v16c0 7-6 12-13 12s-13-5-13-12V25z" fill="#FFF8EE" stroke="#3D2A1E" stroke-width="2.6" stroke-linejoin="round"/><path d="M42 29h5c4 0 6 2.5 6 5.5S51 40 47 40h-5" fill="none" stroke="#3D2A1E" stroke-width="2.6"/><ellipse cx="29" cy="25" rx="13" ry="4" fill="#B67648" stroke="#3D2A1E" stroke-width="2.4"/><path d="M24 14c0-2 2-3 2-5m8 5c0-2 2-3 2-5" fill="none" stroke="#8C6245" stroke-width="2.2" stroke-linecap="round"/>',
  },
  {
    id: 'boba',
    category: 'drink',
    viewBox: '0 0 64 64',
    svg: '<path d="M20 22h24l-3 31c-.3 2.5-2 4-4.5 4h-9c-2.5 0-4.2-1.5-4.5-4L20 22z" fill="#E8C297" stroke="#3E281B" stroke-width="2.6" stroke-linejoin="round"/><path d="M17 22h30" stroke="#3E281B" stroke-width="3" stroke-linecap="round"/><path d="M35 9l-3 13" stroke="#E45C5C" stroke-width="4" stroke-linecap="round"/><circle cx="26" cy="48" r="2.6" fill="#3E281B"/><circle cx="33" cy="50" r="2.6" fill="#3E281B"/><circle cx="39" cy="47" r="2.6" fill="#3E281B"/><circle cx="29" cy="42" r="2.4" fill="#3E281B"/>',
  },
  {
    id: 'matcha-cup',
    category: 'drink',
    viewBox: '0 0 64 64',
    svg: '<rect x="17" y="21" width="30" height="31" rx="7" fill="#A9CF86" stroke="#253E21" stroke-width="2.6"/><ellipse cx="32" cy="22" rx="15" ry="4.5" fill="#DDF0C5" stroke="#253E21" stroke-width="2.4"/><path d="M25 36c3 2.5 11 2.5 14 0" fill="none" stroke="#253E21" stroke-width="2.2" stroke-linecap="round"/><circle cx="26" cy="31" r="1.8" fill="#253E21"/><circle cx="38" cy="31" r="1.8" fill="#253E21"/>',
  },
  // 工作 / 代码
  {
    id: 'laptop',
    category: 'work',
    viewBox: '0 0 64 64',
    svg: '<rect x="14" y="16" width="36" height="25" rx="3.5" fill="#DCE8F8" stroke="#233142" stroke-width="2.6"/><path d="M9 44h46l-4 5H13l-4-5z" fill="#95AAC7" stroke="#233142" stroke-width="2.6" stroke-linejoin="round"/><path d="M22 26l4 3-4 3m8 0h8" fill="none" stroke="#233142" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  {
    id: 'terminal',
    category: 'work',
    viewBox: '0 0 64 64',
    svg: '<rect x="11" y="14" width="42" height="36" rx="7" fill="#232934" stroke="#141820" stroke-width="2.6"/><circle cx="19" cy="21" r="2" fill="#FF6B6B"/><circle cx="25" cy="21" r="2" fill="#FFD166"/><circle cx="31" cy="21" r="2" fill="#51CF66"/><path d="M20 33l6 4-6 4m11 0h10" fill="none" stroke="#8CE99A" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  {
    id: 'lightning',
    category: 'work',
    viewBox: '0 0 64 64',
    svg: '<path d="M36 9L15 35h15l-4 20 23-28H34l2-18z" fill="#FFD449" stroke="#4D3706" stroke-width="2.6" stroke-linejoin="round"/>',
  },
  {
    id: 'check-badge',
    category: 'work',
    viewBox: '0 0 64 64',
    svg: '<circle cx="32" cy="32" r="21" fill="#46B87A" stroke="#18472E" stroke-width="2.6"/><path d="M22 33l7 7 14-16" fill="none" stroke="#FFFFFF" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  // 学习 / 书本
  {
    id: 'open-book',
    category: 'study',
    viewBox: '0 0 64 64',
    svg: '<path d="M11 18c7 0 15 2 21 6 6-4 14-6 21-6v29c-7 0-15 2-21 6-6-4-14-6-21-6V18z" fill="#FFFBF0" stroke="#35312D" stroke-width="2.6" stroke-linejoin="round"/><path d="M32 24v29" stroke="#35312D" stroke-width="2.4"/><path d="M17 27h9m-9 6h8m13-6h9m-9 6h8" stroke="#7A8FA8" stroke-width="2.2" stroke-linecap="round"/>',
  },
  {
    id: 'pencil',
    category: 'study',
    viewBox: '0 0 64 64',
    svg: '<path d="M44 12l8 8-26 26-11 3 3-11 26-26z" fill="#F9CE56" stroke="#3B2E16" stroke-width="2.6" stroke-linejoin="round"/><path d="M40 16l8 8" stroke="#F08383" stroke-width="5"/><path d="M18 38l8 8" stroke="#3B2E16" stroke-width="2.2"/><path d="M15 49l5-2-3-3-2 5z" fill="#3B2E16"/>',
  },
  {
    id: 'graduation',
    category: 'study',
    viewBox: '0 0 64 64',
    svg: '<path d="M32 16L9 27l23 11 23-11-23-11z" fill="#374B73" stroke="#1A2438" stroke-width="2.6" stroke-linejoin="round"/><path d="M18 32v11c0 4 6 7 14 7s14-3 14-7V32" fill="#4A6294" stroke="#1A2438" stroke-width="2.6" stroke-linejoin="round"/><path d="M51 29v14" stroke="#F4C14F" stroke-width="2.6" stroke-linecap="round"/><circle cx="51" cy="45" r="2.6" fill="#F4C14F"/>',
  },
  // 出行 / 运动
  {
    id: 'paper-plane',
    category: 'travel',
    viewBox: '0 0 64 64',
    svg: '<path d="M10 31l44-16-14 38-11-12-19-10z" fill="#F6FAFF" stroke="#2B4063" stroke-width="2.6" stroke-linejoin="round"/><path d="M54 15L29 41l-2 10 8-6" fill="#C7DDF8" stroke="#2B4063" stroke-width="2.3" stroke-linejoin="round"/>',
  },
  {
    id: 'camera',
    category: 'travel',
    viewBox: '0 0 64 64',
    svg: '<path d="M12 24a5 5 0 015-5h6l4-5h10l4 5h6a5 5 0 015 5v21a5 5 0 01-5 5H17a5 5 0 01-5-5V24z" fill="#59687A" stroke="#1E252E" stroke-width="2.6" stroke-linejoin="round"/><circle cx="32" cy="35" r="9.5" fill="#A9D4F5" stroke="#1E252E" stroke-width="2.6"/><circle cx="32" cy="35" r="4" fill="#2E4C6B"/><circle cx="44" cy="26" r="2" fill="#FF8787"/>',
  },
  {
    id: 'bicycle',
    category: 'travel',
    viewBox: '0 0 64 64',
    svg: '<circle cx="18" cy="43" r="10" fill="none" stroke="#2C3E50" stroke-width="2.8"/><circle cx="46" cy="43" r="10" fill="none" stroke="#2C3E50" stroke-width="2.8"/><path d="M18 43l11-16h12l5 16M29 27l5 16H18m11-16l-3-6h-5m20 6l3-5h5" fill="none" stroke="#E06348" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  // 灵感 / 星标
  {
    id: 'spark-star',
    category: 'spark',
    viewBox: '0 0 64 64',
    svg: '<path d="M32 9l6.5 14.5L54 26l-11.5 11 2.8 16L32 45.5 18.7 53l2.8-16L10 26l15.5-2.5L32 9z" fill="#FFE066" stroke="#59420A" stroke-width="2.6" stroke-linejoin="round"/>',
  },
  {
    id: 'lightbulb',
    category: 'spark',
    viewBox: '0 0 64 64',
    svg: '<path d="M22 39c-4-4-6-9-6-14a16 16 0 1132 0c0 5-2 10-6 14-2 2-3 4-3 6H25c0-2-1-4-3-6z" fill="#FFE680" stroke="#4D3D10" stroke-width="2.6" stroke-linejoin="round"/><path d="M25 49h14m-11 5h8" stroke="#4D3D10" stroke-width="2.8" stroke-linecap="round"/><path d="M28 29l4 4 4-4" fill="none" stroke="#D97E1A" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
  },
  {
    id: 'heart-doodle',
    category: 'spark',
    viewBox: '0 0 64 64',
    svg: '<path d="M32 52C20 43 11 35 11 24c0-7 5-12 11.5-12 4.3 0 7.7 2.2 9.5 5.6 1.8-3.4 5.2-5.6 9.5-5.6C48 12 53 17 53 24c0 11-9 19-21 28z" fill="#F26B7A" stroke="#571B25" stroke-width="2.6" stroke-linejoin="round"/><path d="M20 22c1-3 3.5-4.5 6-4.5" fill="none" stroke="#FFD6DC" stroke-width="2.4" stroke-linecap="round"/>',
  },
] as const;

const STICKER_MAP = new Map<string, BuiltinSticker>(BUILTIN_STICKERS.map((s) => [s.id, s]));

export function getBuiltinSticker(assetId: string | undefined): BuiltinSticker | undefined {
  return assetId ? STICKER_MAP.get(assetId) : undefined;
}

const ASSET_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

export function createDefaultSticker(assetId: string): NoteStickerConfig {
  return {
    source: 'builtin',
    assetId,
    anchor: 'br',
    offsetX: 0,
    offsetY: 0,
    scale: 0.28,
    rotation: -6,
    opacity: 0.92,
    outline: true,
    textHalo: false,
  };
}

export function createAssetSticker(
  assetId: string,
  frame: NoteStickerFrame = 'none',
): NoteStickerConfig {
  return {
    source: 'asset',
    assetId,
    anchor: 'br',
    offsetX: 0,
    offsetY: 0,
    scale: 0.32,
    rotation: -4,
    opacity: 1,
    outline: true,
    textHalo: false,
    frame,
  };
}

export function normalizeSticker(sticker: NoteStickerConfig | null | undefined): NoteStickerConfig | null {
  if (!sticker) return null;
  const isBuiltin = sticker.source === 'builtin' && STICKER_MAP.has(sticker.assetId);
  const isAsset = sticker.source === 'asset' && ASSET_ID_RE.test(sticker.assetId);
  if (!isBuiltin && !isAsset) return null;
  const anchor =
    sticker.anchor === 'tl' || sticker.anchor === 'tr' || sticker.anchor === 'bl' || sticker.anchor === 'br'
      ? sticker.anchor
      : 'br';
  const frame: NoteStickerFrame =
    sticker.frame === 'polaroid' || sticker.frame === 'circle' ? sticker.frame : 'none';
  const clamp = (v: number, lo: number, hi: number, fallback: number) =>
    Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
  return {
    source: isAsset ? 'asset' : 'builtin',
    assetId: sticker.assetId,
    anchor,
    offsetX: clamp(sticker.offsetX, -0.45, 0.45, 0),
    offsetY: clamp(sticker.offsetY, -0.45, 0.45, 0),
    scale: clamp(sticker.scale, 0.16, 0.48, isAsset ? 0.32 : 0.28),
    rotation: clamp(sticker.rotation, -180, 180, 0),
    opacity: clamp(sticker.opacity, 0.15, 1, isAsset ? 1 : 0.92),
    outline: Boolean(sticker.outline),
    textHalo: Boolean(sticker.textHalo),
    ...(isAsset && frame !== 'none' ? { frame } : {}),
  };
}

export function withContextApps(
  appearance: NoteAppearance | undefined,
  contextApps: string[],
): NoteAppearance {
  const base: NoteAppearance = appearance?.version === 1 ? { ...appearance } : { version: 1 };
  const cleaned = Array.from(
    new Set(contextApps.map((k) => k.trim().toLowerCase()).filter(Boolean)),
  );
  if (cleaned.length === 0) {
    const next = { ...base };
    delete next.contextApps;
    return next;
  }
  return { ...base, version: 1, contextApps: cleaned };
}

export function withSticker(
  appearance: NoteAppearance | undefined,
  sticker: NoteStickerConfig | null,
): NoteAppearance {
  const base: NoteAppearance = appearance?.version === 1 ? { ...appearance } : { version: 1 };
  return {
    ...base,
    version: 1,
    sticker,
  };
}

export interface StickerLayoutBox {
  visible: boolean;
  sizePx: number;
  leftPx: number;
  topPx: number;
}

/**
 * 锚点自适应布局：
 * - 四周保留 12px 安全边距
 * - 尺寸按纸卡短边比例缩放，并在极小窗口下自动缩小/隐藏以优先保障正文可读性
 */
export function computeStickerLayout(
  sticker: NoteStickerConfig,
  cardWidth: number,
  cardHeight: number,
): StickerLayoutBox {
  const shortSide = Math.min(cardWidth, cardHeight);
  if (shortSide < 120) {
    return { visible: false, sizePx: 0, leftPx: 0, topPx: 0 };
  }
  const margin = shortSide < 200 ? 10 : 12;
  const maxSafe = Math.max(28, shortSide * 0.46);
  const sizePx = Math.round(Math.min(maxSafe, Math.max(30, shortSide * sticker.scale)));

  const baseX = sticker.anchor === 'tl' || sticker.anchor === 'bl' ? margin : cardWidth - margin - sizePx;
  const baseY = sticker.anchor === 'tl' || sticker.anchor === 'tr' ? margin : cardHeight - margin - sizePx;

  const rawX = baseX + sticker.offsetX * shortSide;
  const rawY = baseY + sticker.offsetY * shortSide;

  const leftPx = Math.round(Math.max(margin, Math.min(cardWidth - margin - sizePx, rawX)));
  const topPx = Math.round(Math.max(margin, Math.min(cardHeight - margin - sizePx, rawY)));
  return { visible: true, sizePx, leftPx, topPx };
}
