// 便签图片附件的 Markdown 无损编解码与格式校验工具：
// - 存库形态：`![photo](clipflow-note://notes/2026/12/<uuid>.png)` 或带尺寸元信息 `![photo|h=168|w=82](clipflow-note://...)`
// - 图片行位于正文之前 → `placement = 'top'`（图片置顶、文字在下）；位于正文之后 → `placement = 'bottom'`
// - 正文编辑时自动拆离为 `{ textBody, images, placement }`，保证文本编辑与手写排版零干扰，
//   同时在 Markdown 导出 / 文件夹同步 / SQLite 持久化中保持 100% 标准可读。

export const NOTE_IMAGE_SCHEME = 'clipflow-note://';

export type NoteImagePlacement = 'top' | 'bottom' | 'right' | 'left' | 'free';

export interface NoteImageItem {
  /** 相对 AppPaths 数据目录的路径，例如 `notes/2026/12/xxxx.png` */
  relPath: string;
  alt: string;
  /** 用户自由调整后的显示高度（px，缺省由自适应布局决定） */
  heightPx?: number;
  /** 单图或自由/浮动模式下调整后的宽度占比（24..100） */
  widthPct?: number;
  /** 自由画布坐标：左缘占正文宽度百分比（0..86） */
  xPct?: number;
  /** 自由画布坐标：顶缘距正文顶部像素偏移（0..2400） */
  yPx?: number;
}

const IMAGE_LINE_RE = /^!\[([^\]]*)\]\(clipflow-note:\/\/([^)\s]+)\)\s*$/;
const INLINE_IMAGE_RE = /!\[([^\]]*)\]\(clipflow-note:\/\/([^)\s]+)\)/g;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;

function parseAltMeta(rawAlt: string): {
  alt: string;
  heightPx?: number;
  widthPct?: number;
  placement?: NoteImagePlacement;
  xPct?: number;
  yPx?: number;
} {
  const parts = rawAlt.split('|');
  const alt = parts[0] ?? '';
  let heightPx: number | undefined;
  let widthPct: number | undefined;
  let placement: NoteImagePlacement | undefined;
  let xPct: number | undefined;
  let yPx: number | undefined;
  for (let i = 1; i < parts.length; i += 1) {
    const seg = parts[i]!.trim();
    const hm = seg.match(/^h=(\d{2,3})$/);
    if (hm) {
      const n = Number(hm[1]);
      if (n >= 54 && n <= 640) heightPx = n;
      continue;
    }
    const wm = seg.match(/^w=(\d{2,3})$/);
    if (wm) {
      const n = Number(wm[1]);
      if (n >= 20 && n <= 100) widthPct = n;
      continue;
    }
    const xm = seg.match(/^x=(\d{1,2})$/);
    if (xm) {
      const n = Number(xm[1]);
      if (n >= 0 && n <= 86) xPct = n;
      continue;
    }
    const ym = seg.match(/^y=(\d{1,4})$/);
    if (ym) {
      const n = Number(ym[1]);
      if (n >= 0 && n <= 2400) yPx = n;
      continue;
    }
    if (
      seg === 'p=right' ||
      seg === 'p=left' ||
      seg === 'p=top' ||
      seg === 'p=bottom' ||
      seg === 'p=free'
    ) {
      placement = seg.slice(2) as NoteImagePlacement;
    }
  }
  return { alt, heightPx, widthPct, placement, xPct, yPx };
}

function encodeAltMeta(
  img: NoteImageItem,
  placementTag?: 'right' | 'left' | 'free',
): string {
  const base = img.alt.replace(/[\]|`\r\n]/g, '');
  const segs: string[] = [base];
  if (typeof img.heightPx === 'number' && Number.isFinite(img.heightPx)) {
    const h = Math.round(Math.max(54, Math.min(640, img.heightPx)));
    segs.push(`h=${h}`);
  }
  if (typeof img.widthPct === 'number' && Number.isFinite(img.widthPct) && img.widthPct < 99) {
    const w = Math.round(Math.max(20, Math.min(100, img.widthPct)));
    segs.push(`w=${w}`);
  }
  if (placementTag) {
    segs.push(`p=${placementTag}`);
  }
  if (
    placementTag === 'free' &&
    typeof img.xPct === 'number' &&
    Number.isFinite(img.xPct) &&
    typeof img.yPx === 'number' &&
    Number.isFinite(img.yPx)
  ) {
    segs.push(`x=${Math.round(Math.max(0, Math.min(86, img.xPct)))}`);
    segs.push(`y=${Math.round(Math.max(0, Math.min(2400, img.yPx)))}`);
  }
  return segs.length === 1 ? base : segs.join('|');
}

/** 将便签正文无损拆分为纯文本正文、图片列表与图片位置（top / bottom / right / left）。 */
export function splitNoteBodyAndImages(body: string): {
  textBody: string;
  images: NoteImageItem[];
  placement: NoteImagePlacement;
} {
  if (!body) return { textBody: '', images: [], placement: 'bottom' };
  const images: NoteImageItem[] = [];
  const textLines: string[] = [];
  let firstNonEmptyKind: 'none' | 'text' | 'image' = 'none';
  let explicitPlacement: NoteImagePlacement | undefined;

  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const fullMatch = trimmed.match(IMAGE_LINE_RE);
    if (fullMatch) {
      const relPath = fullMatch[2]!.replace(/\\/g, '/');
      if (relPath.startsWith('notes/') && !relPath.includes('..')) {
        if (firstNonEmptyKind === 'none') firstNonEmptyKind = 'image';
        const { alt, heightPx, widthPct, placement, xPct, yPx } = parseAltMeta(fullMatch[1] ?? '');
        if (
          !explicitPlacement &&
          (placement === 'right' || placement === 'left' || placement === 'free')
        ) {
          explicitPlacement = placement;
        }
        const item: NoteImageItem = { relPath, alt, heightPx, widthPct };
        if (xPct !== undefined) item.xPct = xPct;
        if (yPx !== undefined) item.yPx = yPx;
        images.push(item);
      }
      continue;
    }

    if (rawLine.includes(NOTE_IMAGE_SCHEME)) {
      const cleaned = rawLine
        .replace(INLINE_IMAGE_RE, (_m, altRaw: string, rel: string) => {
          const norm = rel.replace(/\\/g, '/');
          if (norm.startsWith('notes/') && !norm.includes('..')) {
            if (firstNonEmptyKind === 'none') firstNonEmptyKind = 'image';
            const { alt, heightPx, widthPct, placement, xPct, yPx } = parseAltMeta(altRaw ?? '');
            if (
              !explicitPlacement &&
              (placement === 'right' || placement === 'left' || placement === 'free')
            ) {
              explicitPlacement = placement;
            }
            const item: NoteImageItem = { relPath: norm, alt, heightPx, widthPct };
            if (xPct !== undefined) item.xPct = xPct;
            if (yPx !== undefined) item.yPx = yPx;
            images.push(item);
          }
          return '';
        })
        .trimEnd();
      if (cleaned.trim().length > 0) {
        if (firstNonEmptyKind === 'none') firstNonEmptyKind = 'text';
        textLines.push(cleaned);
      }
      continue;
    }

    if (trimmed.length > 0 && firstNonEmptyKind === 'none') {
      firstNonEmptyKind = 'text';
    }
    textLines.push(rawLine);
  }

  // 清理因图片块位于首尾产生的多余分隔空行
  if (images.length > 0) {
    while (textLines.length > 0 && textLines[textLines.length - 1] === '') {
      textLines.pop();
    }
    if (firstNonEmptyKind === 'image') {
      while (textLines.length > 0 && textLines[0] === '') {
        textLines.shift();
      }
    }
  }

  const hasText = textLines.some((l) => l.trim().length > 0);
  const placement: NoteImagePlacement =
    images.length > 0 && explicitPlacement
      ? explicitPlacement
      : images.length > 0 && firstNonEmptyKind === 'image' && hasText
        ? 'top'
        : 'bottom';

  return {
    textBody: textLines.join('\n'),
    images,
    placement,
  };
}

/** 将纯文本正文、图片列表与位置重新合成为标准 Markdown。 */
export function composeNoteBodyWithImages(
  textBody: string,
  images: NoteImageItem[],
  placement: NoteImagePlacement = 'bottom',
): string {
  if (images.length === 0) return textBody;
  const cleanText = textBody.replace(/(?:\r?\n)+$/u, '');
  const placementTag =
    placement === 'right' || placement === 'left' || placement === 'free' ? placement : undefined;
  const imgLines = images.map(
    (img, idx) =>
      `![${encodeAltMeta(img, idx === 0 ? placementTag : undefined)}](${NOTE_IMAGE_SCHEME}${img.relPath})`,
  );
  if (!cleanText) return imgLines.join('\n');
  if (placement === 'top') {
    return `${imgLines.join('\n')}\n\n${cleanText.replace(/^\s+/u, '')}`;
  }
  return `${cleanText}\n\n${imgLines.join('\n')}`;
}

/** 仅提取便签正文中的图片列表（供边缘牌组与管理页渲染微缩相册栈）。 */
export function extractNoteImages(body: string): NoteImageItem[] {
  if (!body || !body.includes(NOTE_IMAGE_SCHEME)) return [];
  return splitNoteBodyAndImages(body).images;
}

/** 校验本地路径是否为支持的图片文件。 */
export function isSupportedImagePath(path: string): boolean {
  return IMAGE_EXT_RE.test(path.trim());
}

/** 根据 MIME 类型提取规范扩展名。 */
export function extFromImageMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  if (lower.includes('bmp')) return 'bmp';
  if (lower.includes('avif')) return 'avif';
  return 'png';
}
