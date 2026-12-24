// NoteRichEditor 纯 DOM / Markdown 双向编解码器、选区光标工具与实时触发块渲染器（零 React 依赖）。

import type { NoteTrigger } from '@/lib/types';

import { parseInlineTodoSegments } from './noteMarkdown';
import {
  formatClockMarginalia,
  formatCountdownDigits,
  formatOverdueElapsed,
  type GhostSuggestion,
} from './noteTriggers';

export type RichFormatCommand = 'bold' | 'italic' | 'underline' | 'strikeThrough';
export type RichBlockType = 'body' | 'h1' | 'h2' | 'h3';

export interface RichFormatState {
  blockType: RichBlockType;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  bullet: boolean;
  todo: boolean;
  hasLink: boolean;
}

export interface FloatingBarState {
  visible: boolean;
  left: number;
  top: number;
  below: boolean;
  blockType: RichBlockType;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  hasLink: boolean;
}

export interface LinkModalDraft {
  open: boolean;
  selectedText: string;
  url: string;
}

export interface GhostState {
  visible: boolean;
  left: number;
  top: number;
  floating: boolean;
  above: boolean;
  typedWithAt: string;
  suggestions: GhostSuggestion[];
  index: number;
  swapGen: number;
}

export interface TriggerHoverBarState {
  visible: boolean;
  left: number;
  top: number;
  below: boolean;
  align: 'left' | 'center' | 'right';
  trigger: NoteTrigger;
  isTodoLine: boolean;
  tokenKey: string;
}

export interface BlockDragVisualState {
  active: boolean;
  kind: 'todo' | 'bullet' | 'text' | 'trigger';
  todoDone?: boolean;
  label: string;
  ghostX: number;
  ghostY: number;
  tiltDeg: number;
  caret: { left: number; top: number; height: number } | null;
  inlineSlot: { left: number; top: number; height: number } | null;
  dropLine: { top: number; left: number; width: number } | null;
}

export interface HoveredBlockGrip {
  top: number;
  height: number;
  isTodo: boolean;
}

export type LineDropPlan =
  | { kind: 'before' | 'after'; targetLine: HTMLElement }
  | { kind: 'inline-append'; targetLine: HTMLElement }
  | { kind: 'split'; targetLine: HTMLElement; range: Range };

export interface SlashState {
  visible: boolean;
  left: number;
  top: number;
  above: boolean;
  query: string;
  rawToken: string;
  index: number;
}

export type SlashCommandId =
  | 'todo'
  | 'reminder'
  | 'pomodoro'
  | 'image'
  | 'voice'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'bullet'
  | 'link'
  | 'divider';

export const GHOST_AT_RE =
  /(?:^|[\s(（[【,，])(@(?:(?:番茄|明天|今晚|到明天|下午|晚上)\s+[^\s]*|[^\s]*))$/i;

export const TODO_MD_RE = /^(\s*)[-*+]\s+\[([ xX])\]\s?(.*)$/;
export const BULLET_MD_RE = /^(\s*)[-*+]\s+(.*)$/;
export const HEADING_MD_RE = /^(#{1,3})\s+(.*)$/;
export const TODO_TRIGGER_RE = /^(\s*[-*+]\s+\[([ xX])\]|\s*\[\s*\])\s$/;
export const BULLET_TRIGGER_RE = /^[-*+]\s$/;
export const HEADING_TRIGGER_RE = /^(#{1,3})\s$/;

export const DEFAULT_FMT: RichFormatState = {
  blockType: 'body',
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  bullet: false,
  todo: false,
  hasLink: false,
};

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeAttr(raw: string): string {
  return escapeHtml(raw).replace(/"/g, '&quot;');
}

export function sanitizeHref(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+/i.test(trimmed)) return `https://${trimmed}`;
  return '';
}

export function inlineMdToHtml(escaped: string): string {
  let out = escaped;
  const tokens: string[] = [];
  const stash = (html: string) => {
    const idx = tokens.push(html) - 1;
    return `\uE000TOK${idx}\uE000`;
  };

  // 1) 行内代码
  out = out.replace(/`([^`\n]+)`/g, (_m, inner: string) => stash(`<code>${inner}</code>`));
  // 2) Markdown 链接 [label](https://...)
  out = out.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_m, label: string, url: string) => {
      const safeUrl = url.replace(/&amp;/g, '&');
      const attr = escapeAttr(safeUrl);
      return stash(
        `<a class="hmn-rt-link" href="${attr}" data-href="${attr}" data-tip="${attr}">${label}</a>`,
      );
    },
  );
  // 3) 粗体、删除线、下划线、斜体
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  out = out.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
  out = out.replace(/&lt;u&gt;(.+?)&lt;\/u&gt;/gi, '<u>$1</u>');
  out = out.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  // 还原暂存节点
  out = out.replace(/\uE000TOK(\d+)\uE000/g, (_m, idx: string) => tokens[Number(idx)] ?? '');
  return out;
}

export function buildInlineTodoHtml(done: boolean, innerHtml: string): string {
  return `<span class="hmn-rt-inline-todo" data-inline-todo="1" data-todo="${done ? 'done' : 'open'}"><span class="hmn-rt-cb hmn-rt-cb--inline" contenteditable="false" data-cb="1" role="checkbox" aria-checked="${done ? 'true' : 'false'}"></span><span class="hmn-rt-inline-todo-body">${innerHtml || '\u200B'}</span></span>`;
}

export function createInlineTodoEl(done: boolean, innerHtml: string): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = 'hmn-rt-inline-todo';
  span.dataset.inlineTodo = '1';
  span.dataset.todo = done ? 'done' : 'open';
  const cb = document.createElement('span');
  cb.className = 'hmn-rt-cb hmn-rt-cb--inline';
  cb.contentEditable = 'false';
  cb.dataset.cb = '1';
  cb.setAttribute('role', 'checkbox');
  cb.setAttribute('aria-checked', done ? 'true' : 'false');
  const body = document.createElement('span');
  body.className = 'hmn-rt-inline-todo-body';
  body.innerHTML = innerHtml && innerHtml !== '<br>' ? innerHtml : '\u200B';
  span.appendChild(cb);
  span.appendChild(body);
  return span;
}

export function lineWithInlineTodosToHtml(rawLine: string): string {
  const segs = parseInlineTodoSegments(rawLine);
  if (segs.length === 1 && segs[0]!.kind === 'text') {
    return inlineMdToHtml(escapeHtml(rawLine));
  }
  return segs
    .map((seg) => {
      if (seg.kind === 'text') {
        return inlineMdToHtml(escapeHtml(seg.text));
      }
      return ` ${buildInlineTodoHtml(seg.done, inlineMdToHtml(escapeHtml(seg.text)))}`;
    })
    .join('');
}

export function markdownToEditorHtml(markdown: string): string {
  if (!markdown) return '';
  const lines = markdown.split(/\r?\n/);
  return lines
    .map((line) => {
      const todo = line.match(TODO_MD_RE);
      if (todo) {
        const done = todo[2] === 'x' || todo[2] === 'X';
        const inner = inlineMdToHtml(escapeHtml(todo[3] ?? ''));
        return `<div class="hmn-rt-line hmn-rt-todo" data-todo="${done ? 'done' : 'open'}"><span class="hmn-rt-cb" contenteditable="false" data-cb="1" role="checkbox" aria-checked="${done ? 'true' : 'false'}"></span><span class="hmn-rt-todo-body">${inner || '<br>'}</span></div>`;
      }
      const heading = line.match(HEADING_MD_RE);
      if (heading) {
        const level = heading[1]!.length as 1 | 2 | 3;
        const inner = lineWithInlineTodosToHtml(heading[2] ?? '');
        return `<div class="hmn-rt-line hmn-rt-h hmn-rt-h${level}" data-heading="${level}">${inner || '<br>'}</div>`;
      }
      const bullet = line.match(BULLET_MD_RE);
      if (bullet) {
        const inner = lineWithInlineTodosToHtml(bullet[2] ?? '');
        return `<div class="hmn-rt-line hmn-rt-bullet" data-bullet="1"><span class="hmn-rt-dot" contenteditable="false" data-dot="1">•</span><span class="hmn-rt-bullet-body">${inner || '<br>'}</span></div>`;
      }
      const inner = lineWithInlineTodosToHtml(line);
      return `<div class="hmn-rt-line">${inner || '<br>'}</div>`;
    })
    .join('');
}

export function serializeInline(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent ?? '').replace(/\u00A0/g, ' ').replace(/\u200B/g, '');
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const el = node as HTMLElement;
  const tag = el.tagName;
  if (tag === 'svg' || tag === 'SVG') return '';
  if (el.dataset.cb === '1' || el.dataset.dot === '1' || el.dataset.trigMeta === '1') return '';
  if (el.dataset.inlineTodo === '1') {
    const done = el.dataset.todo === 'done';
    const bodyEl = el.querySelector<HTMLElement>('.hmn-rt-inline-todo-body');
    let bodyText = '';
    if (bodyEl) {
      for (const child of Array.from(bodyEl.childNodes)) {
        bodyText += serializeInline(child);
      }
    }
    return ` [${done ? 'x' : ' '}] ${bodyText.trim()}`;
  }
  if (el.dataset.trigRaw) return el.dataset.trigRaw;
  if (tag === 'BR') return '';

  let inner = '';
  for (const child of Array.from(el.childNodes)) {
    inner += serializeInline(child);
  }
  if (!inner) return '';

  if (tag === 'A') {
    const href = (el.dataset.href || el.getAttribute('href') || '').trim();
    if (href && /^https?:\/\//i.test(href)) {
      return `[${inner}](${href})`;
    }
    return inner;
  }

  let bold = tag === 'STRONG' || tag === 'B';
  let italic = tag === 'EM' || tag === 'I';
  let underline = tag === 'U';
  let strike = tag === 'S' || tag === 'DEL' || tag === 'STRIKE';
  const code = tag === 'CODE';

  if (tag === 'SPAN' || tag === 'FONT') {
    const fw = el.style.fontWeight;
    if (fw === 'bold' || fw === 'bolder' || Number(fw) >= 600) bold = true;
    if (el.style.fontStyle === 'italic') italic = true;
    const td = el.style.textDecoration || el.style.textDecorationLine || '';
    if (td.includes('underline')) underline = true;
    if (td.includes('line-through')) strike = true;
  }

  let res = inner;
  if (code) res = `\`${res}\``;
  if (underline) res = `<u>${res}</u>`;
  if (strike) res = `~~${res}~~`;
  if (italic) res = `*${res}*`;
  if (bold) res = `**${res}**`;
  return res;
}

export function editorDomToMarkdown(root: HTMLElement): string {
  const lines: string[] = [];
  let pendingInline = '';

  const flushPending = () => {
    if (pendingInline.length > 0) {
      lines.push(pendingInline);
      pendingInline = '';
    }
  };

  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      pendingInline += (child.textContent ?? '').replace(/\u00A0/g, ' ').replace(/\u200B/g, '');
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const el = child as HTMLElement;
    const tag = el.tagName;
    if (tag === 'BR') {
      lines.push(pendingInline);
      pendingInline = '';
      continue;
    }
    if (tag === 'DIV' || tag === 'P' || tag === 'LI' || tag === 'H1' || tag === 'H2' || tag === 'H3') {
      flushPending();
      if (el.classList.contains('hmn-rt-todo')) {
        const done = el.dataset.todo === 'done';
        const bodyEl = el.querySelector<HTMLElement>('.hmn-rt-todo-body') ?? el;
        let text = '';
        for (const c of Array.from(bodyEl.childNodes)) text += serializeInline(c);
        lines.push(`- [${done ? 'x' : ' '}] ${text}`);
      } else if (el.classList.contains('hmn-rt-bullet')) {
        const bodyEl = el.querySelector<HTMLElement>('.hmn-rt-bullet-body') ?? el;
        let text = '';
        for (const c of Array.from(bodyEl.childNodes)) text += serializeInline(c);
        lines.push(`- ${text}`);
      } else if (el.dataset.heading === '1' || el.dataset.heading === '2' || el.dataset.heading === '3') {
        const level = Number(el.dataset.heading);
        let text = '';
        for (const c of Array.from(bodyElOfHeading(el).childNodes)) text += serializeInline(c);
        lines.push(`${'#'.repeat(level)} ${text}`);
      } else {
        let text = '';
        for (const c of Array.from(el.childNodes)) text += serializeInline(c);
        lines.push(text);
      }
      continue;
    }
    pendingInline += serializeInline(el);
  }
  flushPending();

  if (lines.length === 1 && lines[0] === '') {
    const hasSpecial =
      root.querySelector('.hmn-rt-todo, .hmn-rt-bullet, .hmn-rt-h') !== null;
    if (!hasSpecial) return '';
  }
  return lines.join('\n');
}

function bodyElOfHeading(el: HTMLElement): HTMLElement {
  return el;
}

export function createLineEl(htmlInner = ''): HTMLDivElement {
  const div = document.createElement('div');
  div.className = 'hmn-rt-line';
  div.innerHTML = htmlInner || '<br>';
  return div;
}

export function createHeadingEl(level: 1 | 2 | 3, htmlInner = ''): HTMLDivElement {
  const div = document.createElement('div');
  div.className = `hmn-rt-line hmn-rt-h hmn-rt-h${level}`;
  div.dataset.heading = String(level);
  div.innerHTML = htmlInner || '<br>';
  return div;
}

export function createBulletEl(htmlInner = ''): HTMLDivElement {
  const div = document.createElement('div');
  div.className = 'hmn-rt-line hmn-rt-bullet';
  div.dataset.bullet = '1';

  const dot = document.createElement('span');
  dot.className = 'hmn-rt-dot';
  dot.contentEditable = 'false';
  dot.dataset.dot = '1';
  dot.textContent = '•';

  const body = document.createElement('span');
  body.className = 'hmn-rt-bullet-body';
  body.innerHTML = htmlInner || '<br>';

  div.append(dot, body);
  return div;
}

export function createTodoEl(done: boolean, htmlInner = ''): HTMLDivElement {
  const div = document.createElement('div');
  div.className = 'hmn-rt-line hmn-rt-todo';
  div.dataset.todo = done ? 'done' : 'open';

  const cb = document.createElement('span');
  cb.className = 'hmn-rt-cb';
  cb.contentEditable = 'false';
  cb.dataset.cb = '1';
  cb.setAttribute('role', 'checkbox');
  cb.setAttribute('aria-checked', done ? 'true' : 'false');

  const body = document.createElement('span');
  body.className = 'hmn-rt-todo-body';
  body.innerHTML = htmlInner || '<br>';

  div.append(cb, body);
  return div;
}

export function lineInnerHtml(line: HTMLElement): string {
  const inner =
    line.querySelector<HTMLElement>('.hmn-rt-todo-body') ??
    line.querySelector<HTMLElement>('.hmn-rt-bullet-body') ??
    line;
  return inner.innerHTML === '<br>' ? '' : inner.innerHTML;
}

export function placeCaret(el: Node, atEnd: boolean) {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  if (el.nodeType === Node.TEXT_NODE) {
    const len = (el.textContent ?? '').length;
    range.setStart(el, atEnd ? len : 0);
    range.collapse(true);
  } else if (el.nodeType === Node.ELEMENT_NODE) {
    const elem = el as HTMLElement;
    // 优先精准定位到可编辑文本节点或块首 `<br>` 之前，避免 Chromium 把光标吸附到左侧 contenteditable="false" 勾选框上
    if (atEnd) {
      const walker = document.createTreeWalker(elem, NodeFilter.SHOW_TEXT);
      let lastText: Text | null = null;
      while (walker.nextNode()) {
        const t = walker.currentNode as Text;
        if (!t.parentElement?.closest('[contenteditable="false"]')) {
          lastText = t;
        }
      }
      if (lastText) {
        range.setStart(lastText, lastText.data.length);
        range.collapse(true);
      } else {
        range.setStart(elem, 0);
        range.collapse(true);
      }
    } else {
      const first = elem.firstChild;
      if (first?.nodeType === Node.TEXT_NODE) {
        range.setStart(first, 0);
        range.collapse(true);
      } else {
        range.setStart(elem, 0);
        range.collapse(true);
      }
    }
  } else {
    range.selectNodeContents(el);
    range.collapse(!atEnd);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}

/** 防止 Chromium 把折叠光标误放进待办勾选框/圆点或相邻不可编辑节点之前。 */
export function normalizeCaretInLine(root: HTMLElement): void {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return;
  const anchor = sel.anchorNode;
  if (!anchor || !root.contains(anchor)) return;
  const line = closestLineIn(root, anchor);
  if (!line) return;
  const bodyEl =
    line.querySelector<HTMLElement>('.hmn-rt-todo-body') ??
    line.querySelector<HTMLElement>('.hmn-rt-bullet-body');
  if (!bodyEl) return;
  if (anchor === bodyEl || bodyEl.contains(anchor)) return;
  placeCaret(bodyEl, false);
}

export function closestLineIn(root: HTMLElement, node: Node | null): HTMLElement | null {
  let cur: Node | null = node;
  while (cur && cur !== root) {
    if (cur.nodeType === Node.ELEMENT_NODE) {
      const el = cur as HTMLElement;
      if (el.parentElement === root && (el.tagName === 'DIV' || el.tagName === 'P')) {
        return el;
      }
    }
    cur = cur.parentNode;
  }
  return null;
}

export function closestAnchorIn(root: HTMLElement, node: Node | null): HTMLAnchorElement | null {
  let cur: Node | null = node;
  while (cur && cur !== root) {
    if (cur.nodeType === Node.ELEMENT_NODE && (cur as HTMLElement).tagName === 'A') {
      return cur as HTMLAnchorElement;
    }
    cur = cur.parentNode;
  }
  return null;
}

export function isCaretAtStartOf(container: HTMLElement, range: Range): boolean {
  if (!range.collapsed) return false;
  const probe = document.createRange();
  probe.selectNodeContents(container);
  probe.setEnd(range.startContainer, range.startOffset);
  return probe.toString().length === 0;
}

export function blockTypeOf(line: HTMLElement | null): RichBlockType {
  if (!line) return 'body';
  if (line.dataset.heading === '1') return 'h1';
  if (line.dataset.heading === '2') return 'h2';
  if (line.dataset.heading === '3') return 'h3';
  return 'body';
}

export function renderRollingDigitsInto(container: HTMLElement, text: string, prevText: string) {
  const prevChars = Array.from(prevText);
  const nextChars = Array.from(text);
  const existing = Array.from(container.children) as HTMLElement[];

  if (existing.length !== nextChars.length) {
    container.textContent = '';
    nextChars.forEach((ch, idx) => {
      const span = document.createElement('span');
      span.className = 'hmn-digit';
      if (prevText && prevChars[idx] !== ch) {
        span.classList.add('is-rolling');
      }
      span.textContent = ch;
      container.appendChild(span);
    });
    return;
  }

  nextChars.forEach((ch, idx) => {
    const slot = existing[idx]!;
    if (slot.textContent !== ch) {
      slot.textContent = ch;
      slot.classList.remove('is-rolling');
      void slot.offsetWidth;
      slot.classList.add('is-rolling');
    }
  });
}

export function updateLiveTriggerElement(el: HTMLElement, trig: NoteTrigger, nowMs: number) {
  const kind = trig.kind;
  el.dataset.trigId = trig.id;
  el.dataset.trigStatus = trig.status;
  el.classList.toggle('is-paused', trig.paused);
  el.classList.toggle('is-fired', trig.status === 'fired');
  el.classList.toggle('is-done', trig.status === 'done');

  if (kind === 'countdown' || kind === 'pomodoro') {
    const digitsEl = el.querySelector<HTMLElement>('.hmn-rt-trig__digits');
    const barEl = el.querySelector<HTMLElement>('.hmn-rt-trig__inkbar');
    if (!digitsEl) return;

    let display = '';
    let progress = 0;
    if (trig.status === 'done') {
      const mins = Math.max(1, Math.round((trig.durationMs ?? 60_000) / 60_000));
      display = `✓ ${mins}m`;
      progress = 0;
      el.classList.remove('is-overdue');
    } else if (trig.status === 'fired') {
      const refMs = trig.firedAtMs ?? trig.fireAtMs ?? nowMs;
      display = formatOverdueElapsed(refMs, nowMs);
      progress = 0;
      el.classList.toggle('is-overdue', nowMs - refMs >= 45_000);
    } else {
      const rem = trig.paused
        ? Math.max(0, trig.remainingMs ?? trig.durationMs ?? 0)
        : Math.max(0, (trig.fireAtMs ?? nowMs) - nowMs);
      display = formatCountdownDigits(rem);
      const total = Math.max(1_000, trig.durationMs ?? rem);
      progress = Math.max(0, Math.min(1, rem / total));
      el.classList.remove('is-overdue');
    }

    const prev = digitsEl.dataset.lastDigits ?? '';
    if (prev !== display) {
      renderRollingDigitsInto(digitsEl, display, prev);
      digitsEl.dataset.lastDigits = display;
    }
    if (barEl) {
      barEl.style.setProperty('--ink-prog', progress.toFixed(4));
    }
    delete el.dataset.tip;
    return;
  }

  const metaEl = el.querySelector<HTMLElement>('.hmn-rt-trig__meta');
  if (!metaEl) return;
  let metaText = '';
  if (kind === 'clock') {
    if (trig.status === 'done') {
      metaText = '✓';
      el.classList.remove('is-overdue');
    } else if (trig.status === 'fired') {
      const refMs = trig.firedAtMs ?? trig.fireAtMs ?? nowMs;
      metaText = formatOverdueElapsed(refMs, nowMs);
      el.classList.toggle('is-overdue', nowMs - refMs >= 45_000);
    } else if (trig.fireAtMs) {
      metaText = formatClockMarginalia(trig.fireAtMs, nowMs);
      el.classList.toggle('is-overdue', nowMs - trig.fireAtMs >= 45_000);
    }
  } else if (kind === 'app') {
    el.classList.remove('is-overdue');
    if (trig.status === 'done') metaText = '✓';
    else if (trig.status === 'fired') metaText = '已打开';
    else metaText = trig.appArmedAfterLeave ? '下次切回' : '打开时';
  }
  const prevMeta = metaEl.dataset.lastMeta ?? '';
  if (prevMeta !== metaText) {
    metaEl.textContent = metaText;
    metaEl.dataset.lastMeta = metaText;
    metaEl.classList.toggle('is-empty', metaText.length === 0);
    if (metaText) {
      metaEl.classList.remove('is-morphing');
      void metaEl.offsetWidth;
      metaEl.classList.add('is-morphing');
    }
  }
}
