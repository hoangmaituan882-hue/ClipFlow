// 屏幕时间 AI 助手专用流式 Markdown 渲染器：
// - 复用全站 DOMPurify 净化的 GFM Markdown 渲染（表格 / 引用 / 列表 / 代码块 / 链接）与 BudouX 中文排版；
// - 流式输出期间按词（中文 2–4 字、英文单词）柔化淡入（opacity + 3px blur → 清晰），零整段突兀蹦出；
// - 末尾跟随强调色脉动光标，外层平滑长高；流式结束后自动为代码块注入轻量一键复制按钮，并拦截外链安全打开。

import { useEffect, useLayoutEffect, useRef } from 'react';

import { clipboard, system } from '@/lib/ipc';
import { renderMarkdown } from '@/lib/markdown';
import { prefersReducedMotion } from '@/lib/fluidSpring';
import { notify } from '@/ui/overlays';
import { chunkText } from '@/views/ai/StreamText';
import { settledEnd } from '@/views/ai/settled';

const FADE_MS = 380;
const STAGGER_MS = 28;
const STAGGER_MAX_MS = 420;

function wrapStreamChunks(root: HTMLElement): HTMLSpanElement[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest('pre, code, button')
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  const texts: Text[] = [];
  while (walker.nextNode()) texts.push(walker.currentNode as Text);
  const spans: HTMLSpanElement[] = [];
  for (const node of texts) {
    const value = node.nodeValue ?? '';
    if (!value.trim()) continue;
    const fragment = document.createDocumentFragment();
    for (const piece of chunkText(value)) {
      const span = document.createElement('span');
      span.className = 'st-ai-chunk';
      span.textContent = piece;
      fragment.appendChild(span);
      spans.push(span);
    }
    node.replaceWith(fragment);
  }
  return spans;
}

function appendStreamCaret(root: HTMLElement) {
  let host: HTMLElement = root;
  for (;;) {
    const last = host.lastElementChild as HTMLElement | null;
    if (
      !last ||
      ['PRE', 'TABLE', 'HR', 'BR', 'IMG'].includes(last.tagName) ||
      last.classList.contains('st-ai-chunk')
    ) {
      break;
    }
    host = last;
  }
  const caret = document.createElement('span');
  caret.className = 'st-ai-caret';
  caret.setAttribute('aria-hidden', 'true');
  host.appendChild(caret);
}

function decorateCodeBlocks(root: HTMLElement, isZh: boolean) {
  const pres = root.querySelectorAll<HTMLPreElement>('pre');
  for (const pre of pres) {
    if (pre.querySelector('.st-ai-code-bar')) continue;
    const code = pre.querySelector('code');
    const langMatch = code?.className.match(/language-([\w#+.-]+)/);
    const lang = langMatch?.[1] ?? '';
    const bar = document.createElement('div');
    bar.className = 'st-ai-code-bar';

    const langEl = document.createElement('span');
    langEl.className = 'st-ai-code-lang';
    langEl.textContent = lang || (isZh ? '代码' : 'code');
    bar.appendChild(langEl);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'st-ai-code-copy';
    btn.textContent = isZh ? '复制' : 'Copy';
    btn.dataset.copyLabel = btn.textContent;
    btn.dataset.copiedLabel = isZh ? '已复制' : 'Copied';
    bar.appendChild(btn);

    pre.prepend(bar);
  }
}

function renderStreamPart(source: string, isZh: boolean): { nodes: ChildNode[]; spans: HTMLSpanElement[] } {
  const holder = document.createElement('div');
  holder.innerHTML = renderMarkdown(source);
  decorateCodeBlocks(holder, isZh);
  const spans = wrapStreamChunks(holder);
  return { nodes: [...holder.childNodes], spans };
}

export function AssistantStreamMarkdown({
  content,
  streaming,
  isZh,
}: {
  content: string;
  streaming: boolean;
  isZh: boolean;
}) {
  const clipRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const streamedRef = useRef(streaming);
  if (streaming) streamedRef.current = true;
  const birthsRef = useRef<number[]>([]);
  const settledRef = useRef({ source: '', nodes: 0, spans: 0 });

  useLayoutEffect(() => {
    const box = innerRef.current;
    const outer = clipRef.current;
    if (!box || !outer) return;

    const reduced = prefersReducedMotion();
    if (!streamedRef.current || reduced) {
      settledRef.current = { source: '', nodes: 0, spans: 0 };
      box.innerHTML = renderMarkdown(content);
      decorateCodeBlocks(box, isZh);
      if (streaming && !reduced) appendStreamCaret(box);
      outer.style.height = '';
      return;
    }

    let spans: HTMLSpanElement[];
    let first: number;
    const kept = settledRef.current;
    const end = streaming ? settledEnd(content) : 0;
    if (end > 0 && end >= kept.source.length && content.startsWith(kept.source)) {
      while (box.childNodes.length > kept.nodes) box.lastChild!.remove();
      box.querySelector('.st-ai-caret')?.remove();
      first = kept.spans;
      spans = [];
      if (end > kept.source.length) {
        const part = renderStreamPart(content.slice(kept.source.length, end), isZh);
        box.append(...part.nodes);
        spans.push(...part.spans);
        settledRef.current = {
          source: content.slice(0, end),
          nodes: kept.nodes + part.nodes.length,
          spans: kept.spans + part.spans.length,
        };
      }
      const tail = renderStreamPart(content.slice(end), isZh);
      box.append(...tail.nodes);
      spans.push(...tail.spans);
    } else {
      settledRef.current = { source: '', nodes: 0, spans: 0 };
      box.innerHTML = renderMarkdown(content);
      decorateCodeBlocks(box, isZh);
      spans = wrapStreamChunks(box);
      first = 0;
    }

    const now = performance.now();
    const known = birthsRef.current;
    const total = first + spans.length;
    known.length = Math.min(known.length, total);
    const fresh = total - known.length;
    for (let i = 0; i < fresh; i += 1) {
      known.push(now + Math.min(i * STAGGER_MS, STAGGER_MAX_MS));
    }
    for (let i = 0; i < spans.length; i += 1) {
      const birth = known[first + i] ?? now;
      const elapsed = now - birth;
      if (elapsed >= FADE_MS) continue;
      const span = spans[i]!;
      span.classList.add('st-ai-chunk--in');
      span.style.animationDelay = `${-elapsed}ms`;
    }
    if (streaming) {
      appendStreamCaret(box);
      outer.style.height = `${box.offsetHeight}px`;
      return;
    }
    if (outer.style.height) {
      outer.style.height = `${box.offsetHeight}px`;
      const timer = window.setTimeout(() => {
        if (clipRef.current) clipRef.current.style.height = '';
      }, 240);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [content, streaming, isZh]);

  // 委托处理代码块复制与链接安全打开，零额外 React 子树开销
  useEffect(() => {
    const box = innerRef.current;
    if (!box) return;
    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      const copyBtn = target.closest<HTMLButtonElement>('.st-ai-code-copy');
      if (copyBtn) {
        e.preventDefault();
        const codeText = copyBtn.closest('pre')?.querySelector('code')?.textContent ?? '';
        if (!codeText) return;
        void clipboard
          .copyText(codeText)
          .then(() => {
            copyBtn.textContent = copyBtn.dataset.copiedLabel || 'Copied';
            copyBtn.dataset.copied = 'true';
            window.setTimeout(() => {
              if (!copyBtn.isConnected) return;
              copyBtn.textContent = copyBtn.dataset.copyLabel || 'Copy';
              delete copyBtn.dataset.copied;
            }, 1400);
          })
          .catch(notify.error);
        return;
      }
      const anchor = target.closest<HTMLAnchorElement>('a[href]');
      if (anchor) {
        const href = anchor.getAttribute('href') ?? '';
        e.preventDefault();
        if (/^https?:\/\//i.test(href)) {
          void system.openUrl(href).catch(notify.error);
        }
      }
    };
    box.addEventListener('click', onClick);
    return () => box.removeEventListener('click', onClick);
  }, []);

  return (
    <div ref={clipRef} className="st-ai-stream" data-streaming={streaming || undefined}>
      <div ref={innerRef} className="st-ai-md cn-selectable" />
    </div>
  );
}
