// 中文标题词边界断行工具（BudouX 简体中文模型，规则 9）：
// - 使用 BudouX 在中文标题的词边界插入 <wbr>，配合 CSS 的
//   `[data-zh-breaks='true']:lang(zh) { word-break: keep-all; overflow-wrap: anywhere; text-wrap: balance; }`
// - 绝不对未插入断点的中文启用 keep-all；绝不使用 Intl.Segmenter，也绝不用于正文。

import { model as zhHansModel } from 'budoux-zh-hans';
import { Parser } from 'budoux-parser';
import { Fragment, type ComponentPropsWithoutRef, type ReactNode } from 'react';

const HAN_RE = /\p{Script=Han}/u;
const MAX_CACHE = 400;

let cachedParser: Parser | null = null;
const chunkCache = new Map<string, string[]>();

function getZhParser(): Parser {
  cachedParser ??= new Parser(zhHansModel);
  return cachedParser;
}

/** 用 BudouX 简体中文模型切分标题词块；不含汉字时原样返回单块。 */
export function splitChineseHeading(text: string): string[] {
  if (!text || !HAN_RE.test(text)) return text ? [text] : [];
  const hit = chunkCache.get(text);
  if (hit) return hit;
  const chunks = getZhParser().parse(text);
  if (chunkCache.size >= MAX_CACHE) {
    const oldest = chunkCache.keys().next().value;
    if (oldest !== undefined) chunkCache.delete(oldest);
  }
  chunkCache.set(text, chunks);
  return chunks;
}

/** 判断标题是否真的插入了至少 1 个词边界断点（用于安全挂载 data-zh-breaks）。 */
export function hasChineseBreaks(text: string | null | undefined): boolean {
  if (!text || !HAN_RE.test(text)) return false;
  return splitChineseHeading(text).length > 1;
}

/** 在中文标题的 BudouX 词边界插入 <wbr />。 */
export function renderChineseBreaks(text: string | null | undefined): ReactNode {
  if (!text) return text ?? null;
  const chunks = splitChineseHeading(text);
  if (chunks.length <= 1) return text;
  return chunks.map((chunk, i) => (
    <Fragment key={i}>
      {i > 0 && <wbr />}
      {chunk}
    </Fragment>
  ));
}

/** 返回传给标题元素的 props（仅在确实有 <wbr> 断点时挂 data-zh-breaks="true"）。 */
export function zhHeadingProps(text: string | null | undefined): { 'data-zh-breaks'?: 'true' } {
  return hasChineseBreaks(text) ? { 'data-zh-breaks': 'true' } : {};
}

type HeadingTag = 'h1' | 'h2' | 'h3' | 'h4' | 'div' | 'span' | 'b';

export type ZhHeadingProps<T extends HeadingTag = 'h2'> = {
  as?: T;
  children?: ReactNode;
} & Omit<ComponentPropsWithoutRef<T>, 'as' | 'children'>;

/** 仅在纯字符串中文标题上插入 BudouX <wbr> 并启用词边界平衡断行。 */
export function ZhHeading<T extends HeadingTag = 'h2'>({ as, children, ...rest }: ZhHeadingProps<T>) {
  const Tag = (as ?? 'h2') as HeadingTag;
  const text = typeof children === 'string' ? children : null;
  const hasBreaks = text ? hasChineseBreaks(text) : false;
  const props = rest as Record<string, unknown>;
  return (
    <Tag {...props} data-zh-breaks={hasBreaks ? 'true' : undefined}>
      {hasBreaks && text ? renderChineseBreaks(text) : children}
    </Tag>
  );
}

/**
 * 为已净化后的 Markdown HTML 中的 <h1>–<h3> 注入 BudouX <wbr> 与 data-zh-breaks="true"。
 * 只切分标签之外的纯文本节点，不破坏行内 <code> / <a> 等元素。
 */
export function injectBudouXHeadingBreaks(html: string): string {
  if (!html || !HAN_RE.test(html)) return html;
  return html.replace(/<(h[1-3])(\b[^>]*)>([\s\S]*?)<\/\1>/gi, (full, tag: string, attrs: string, inner: string) => {
    if (!HAN_RE.test(inner)) return full;
    let inserted = false;
    // 跳过 <code>...</code> 内部，其余标签外文本按 BudouX 切词插入 <wbr>
    let inCode = 0;
    const processed = inner.replace(/(<[^>]+>|[^<]+)/g, (part) => {
      if (part.startsWith('<')) {
        if (/^<code\b/i.test(part)) inCode += 1;
        else if (/^<\/code>/i.test(part)) inCode = Math.max(0, inCode - 1);
        return part;
      }
      if (inCode > 0 || !HAN_RE.test(part)) return part;
      const chunks = splitChineseHeading(part);
      if (chunks.length <= 1) return part;
      inserted = true;
      return chunks.join('<wbr>');
    });
    if (!inserted) return full;
    const nextAttrs = /\bdata-zh-breaks=/.test(attrs) ? attrs : `${attrs} data-zh-breaks="true"`;
    return `<${tag}${nextAttrs}>${processed}</${tag}>`;
  });
}
