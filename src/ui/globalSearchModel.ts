// 全局 Ctrl+K 聚合搜索纯数据辅助函数（零副作用，便于单元测试与稳定渲染）。

export type GlobalSearchCategory = 'clipboard' | 'library' | 'ocr' | 'notes' | 'screen';
export type GlobalSearchScope = 'all' | GlobalSearchCategory;

export interface HighlightPart {
  text: string;
  hit: boolean;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 清理便签正文的 Markdown 标记（标题/勾选框/图片/链接/行内代码等），输出紧凑单行摘要。 */
export function stripMarkdownPreview(raw: string | null | undefined, max = 92): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/\r\n?/g, '\n')
    // 图片语法 ![alt](url) -> alt 或空
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt: string) => (alt.trim() ? `[${alt.trim()}]` : ''))
    // 链接语法 [label](url) -> label
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // 行首标题、引用、无序列表与任务复选框
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+\[[ xX]\]\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    // 粗体/斜体/行内代码/删除线包裹符
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?|```/g, ' '))
    .replace(/[*_~`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

/** 开启验证码打码设置时，隐藏剪贴板 OTP 项的明文验证码。 */
export function maskOtpPreview(preview: string | null | undefined, otpMaskEnabled: boolean): string {
  const raw = (preview ?? '').trim();
  if (!raw) return '';
  if (!otpMaskEnabled) return raw;
  const maskedLen = Math.min(8, Math.max(4, raw.length));
  return '•'.repeat(maskedLen);
}

/** 将文本按搜索词拆分为安全的普通片段与高亮片段（零 innerHTML，最多取前 4 个词）。 */
export function splitHighlightParts(text: string, query: string): HighlightPart[] {
  if (!text) return [];
  const terms = Array.from(
    new Set(
      query
        .trim()
        .split(/\s+/)
        .filter((t) => t.length > 0),
    ),
  )
    .sort((a, b) => b.length - a.length)
    .slice(0, 4);

  if (terms.length === 0) {
    return [{ text, hit: false }];
  }

  const re = new RegExp(`(${terms.map(escapeRegExp).join('|')})`, 'gi');
  const rawParts = text.split(re);
  const out: HighlightPart[] = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    const part = rawParts[i];
    if (!part) continue;
    out.push({ text: part, hit: i % 2 === 1 });
  }
  return out;
}

/**
 * 计算各分类单次查询上限：
 * - 切到单一分类时放大该分类返回上限，方便深查；
 * - 其余分类仍保持轻量查询以维持顶部分类计数实时准确。
 */
export function scopeQueryLimit(
  activeScope: GlobalSearchScope,
  target: GlobalSearchCategory,
  hasQuery: boolean,
): number {
  if (activeScope === target) {
    return hasQuery ? 16 : 10;
  }
  return hasQuery ? 6 : 4;
}
