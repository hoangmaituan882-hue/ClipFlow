// Hold My Notes 风格富文本 + Markdown 实时编辑器：
// - 实时支持标题（# / ## / ###）、无序列表（- / *）、可勾选圆角方框待办（- [ ] / - [x]）、可点击链接（[文本](URL)）
// - 选区悬浮深色气泡：H1 / H2 / H3 | B / I / U | 🔗（点击或 Ctrl/Cmd+K 弹出 macOS 风格原生 <dialog> 链接框）
// - 双向无损序列化为标准 Markdown（完美对接 Obsidian 文件夹实时同步与云同步），兼容中文/日文 IME 组合输入

import './notes-rich-editor.css';

import { Link2 } from 'lucide-react';
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import { system } from '@/lib/ipc';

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

export interface NoteRichEditorHandle {
  focus: (atEnd?: boolean) => void;
  setBlockType: (block: RichBlockType) => void;
  toggleBullet: () => void;
  insertTodo: () => void;
  toggleFormat: (cmd: RichFormatCommand) => void;
  openLinkDialog: () => void;
}

export interface NoteRichEditorProps {
  value: string;
  fontFamily: string;
  fontSize: number;
  fontWeight?: number;
  placeholder?: string;
  className?: string;
  onChange: (next: string) => void;
  onBlur?: () => void;
  onFormatStateChange?: (state: RichFormatState) => void;
}

interface FloatingBarState {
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

interface LinkModalDraft {
  open: boolean;
  selectedText: string;
  url: string;
}

const TODO_MD_RE = /^(\s*)[-*+]\s+\[([ xX])\]\s?(.*)$/;
const BULLET_MD_RE = /^(\s*)[-*+]\s+(.*)$/;
const HEADING_MD_RE = /^(#{1,3})\s+(.*)$/;
const TODO_TRIGGER_RE = /^(\s*[-*+]\s+\[([ xX])\]|\s*\[\s*\])\s$/;
const BULLET_TRIGGER_RE = /^[-*+]\s$/;
const HEADING_TRIGGER_RE = /^(#{1,3})\s$/;

const DEFAULT_FMT: RichFormatState = {
  blockType: 'body',
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  bullet: false,
  todo: false,
  hasLink: false,
};

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(raw: string): string {
  return escapeHtml(raw).replace(/"/g, '&quot;');
}

function sanitizeHref(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+/i.test(trimmed)) return `https://${trimmed}`;
  return '';
}

function inlineMdToHtml(escaped: string): string {
  let out = escaped;
  const tokens: string[] = [];
  const stash = (html: string) => {
    const idx = tokens.push(html) - 1;
    return `\u0000TOK${idx}\u0000`;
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
        `<a class="hmn-rt-link" href="${attr}" data-href="${attr}" title="${attr}">${label}</a>`,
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
  out = out.replace(/\u0000TOK(\d+)\u0000/g, (_m, idx: string) => tokens[Number(idx)] ?? '');
  return out;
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
        const inner = inlineMdToHtml(escapeHtml(heading[2] ?? ''));
        return `<div class="hmn-rt-line hmn-rt-h hmn-rt-h${level}" data-heading="${level}">${inner || '<br>'}</div>`;
      }
      const bullet = line.match(BULLET_MD_RE);
      if (bullet) {
        const inner = inlineMdToHtml(escapeHtml(bullet[2] ?? ''));
        return `<div class="hmn-rt-line hmn-rt-bullet" data-bullet="1"><span class="hmn-rt-dot" contenteditable="false" data-dot="1">•</span><span class="hmn-rt-bullet-body">${inner || '<br>'}</span></div>`;
      }
      const inner = inlineMdToHtml(escapeHtml(line));
      return `<div class="hmn-rt-line">${inner || '<br>'}</div>`;
    })
    .join('');
}

function serializeInline(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent ?? '').replace(/\u00A0/g, ' ').replace(/\u200B/g, '');
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const el = node as HTMLElement;
  if (el.dataset.cb === '1' || el.dataset.dot === '1') return '';
  const tag = el.tagName;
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
        for (const c of Array.from(el.childNodes)) text += serializeInline(c);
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

function createLineEl(htmlInner = ''): HTMLDivElement {
  const div = document.createElement('div');
  div.className = 'hmn-rt-line';
  div.innerHTML = htmlInner || '<br>';
  return div;
}

function createHeadingEl(level: 1 | 2 | 3, htmlInner = ''): HTMLDivElement {
  const div = document.createElement('div');
  div.className = `hmn-rt-line hmn-rt-h hmn-rt-h${level}`;
  div.dataset.heading = String(level);
  div.innerHTML = htmlInner || '<br>';
  return div;
}

function createBulletEl(htmlInner = ''): HTMLDivElement {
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

function createTodoEl(done: boolean, htmlInner = ''): HTMLDivElement {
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

function lineInnerHtml(line: HTMLElement): string {
  const inner =
    line.querySelector<HTMLElement>('.hmn-rt-todo-body') ??
    line.querySelector<HTMLElement>('.hmn-rt-bullet-body') ??
    line;
  return inner.innerHTML === '<br>' ? '' : inner.innerHTML;
}

function placeCaret(el: Node, atEnd: boolean) {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(!atEnd);
  sel.removeAllRanges();
  sel.addRange(range);
}

function closestLineIn(root: HTMLElement, node: Node | null): HTMLElement | null {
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

function closestAnchorIn(root: HTMLElement, node: Node | null): HTMLAnchorElement | null {
  let cur: Node | null = node;
  while (cur && cur !== root) {
    if (cur.nodeType === Node.ELEMENT_NODE && (cur as HTMLElement).tagName === 'A') {
      return cur as HTMLAnchorElement;
    }
    cur = cur.parentNode;
  }
  return null;
}

function isCaretAtStartOf(container: HTMLElement, range: Range): boolean {
  if (!range.collapsed) return false;
  const probe = document.createRange();
  probe.selectNodeContents(container);
  probe.setEnd(range.startContainer, range.startOffset);
  return probe.toString().length === 0;
}

function blockTypeOf(line: HTMLElement | null): RichBlockType {
  if (!line) return 'body';
  if (line.dataset.heading === '1') return 'h1';
  if (line.dataset.heading === '2') return 'h2';
  if (line.dataset.heading === '3') return 'h3';
  return 'body';
}

export const NoteRichEditor = forwardRef<NoteRichEditorHandle, NoteRichEditorProps>(
  function NoteRichEditor(
    { value, fontFamily, fontSize, fontWeight = 400, placeholder, className, onChange, onBlur, onFormatStateChange },
    ref,
  ) {
    const { t } = useTranslation();
    const linkTitleId = useId();
    const wrapRef = useRef<HTMLDivElement>(null);
    const editorRef = useRef<HTMLDivElement>(null);
    const toolbarRef = useRef<HTMLDivElement>(null);
    const linkDialogRef = useRef<HTMLDialogElement>(null);
    const linkInputRef = useRef<HTMLInputElement>(null);
    const savedRangeRef = useRef<Range | null>(null);
    const lastEmittedRef = useRef<string | null>(null);
    const composingRef = useRef(false);
    const barVisibleRef = useRef(false);
    const lastFmtRef = useRef<RichFormatState>(DEFAULT_FMT);

    const [bar, setBar] = useState<FloatingBarState>({
      visible: false,
      left: 0,
      top: 0,
      below: false,
      blockType: 'body',
      bold: false,
      italic: false,
      underline: false,
      hasLink: false,
    });

    const [linkModal, setLinkModal] = useState<LinkModalDraft>({
      open: false,
      selectedText: '',
      url: 'https://',
    });

    const isEmpty = value.length === 0;

    // 外部变更同步进 DOM；打字时跳过避免光标跳动
    useEffect(() => {
      const el = editorRef.current;
      if (!el) return;
      if (lastEmittedRef.current === value) return;
      el.innerHTML = markdownToEditorHtml(value);
      lastEmittedRef.current = value;
      setBar((prev) => (prev.visible ? { ...prev, visible: false } : prev));
    }, [value]);

    const emitCurrent = useCallback(() => {
      const el = editorRef.current;
      if (!el) return;
      const md = editorDomToMarkdown(el);
      lastEmittedRef.current = md;
      onChange(md);
    }, [onChange]);

    const readFormatState = useCallback((): RichFormatState => {
      const el = editorRef.current;
      if (!el) return DEFAULT_FMT;
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) {
        return DEFAULT_FMT;
      }
      const line = closestLineIn(el, sel.anchorNode);
      const hasLink = closestAnchorIn(el, sel.anchorNode) !== null;
      let bold = false;
      let italic = false;
      let underline = false;
      let strike = false;
      try {
        bold = document.queryCommandState('bold');
        italic = document.queryCommandState('italic');
        underline = document.queryCommandState('underline');
        strike = document.queryCommandState('strikeThrough');
      } catch {
        // ignore
      }
      return {
        blockType: blockTypeOf(line),
        bold,
        italic,
        underline,
        strike,
        bullet: Boolean(line?.classList.contains('hmn-rt-bullet')),
        todo: Boolean(line?.classList.contains('hmn-rt-todo')),
        hasLink,
      };
    }, []);

    const refreshSelectionBar = useCallback(() => {
      const el = editorRef.current;
      const wrap = wrapRef.current;
      if (!el || !wrap || composingRef.current) return;

      // 未聚焦正文且气泡已关闭时直接跳过，避免标题框/全局选区变化触发多余计算
      const activeEl = document.activeElement;
      if (activeEl !== el && !el.contains(activeEl) && !barVisibleRef.current) {
        return;
      }

      const fmt = readFormatState();
      const prevFmt = lastFmtRef.current;
      if (
        prevFmt.blockType !== fmt.blockType ||
        prevFmt.bold !== fmt.bold ||
        prevFmt.italic !== fmt.italic ||
        prevFmt.underline !== fmt.underline ||
        prevFmt.strike !== fmt.strike ||
        prevFmt.bullet !== fmt.bullet ||
        prevFmt.todo !== fmt.todo ||
        prevFmt.hasLink !== fmt.hasLink
      ) {
        lastFmtRef.current = fmt;
        onFormatStateChange?.(fmt);
      }

      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
        if (barVisibleRef.current) {
          barVisibleRef.current = false;
          setBar((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        }
        return;
      }
      const range = sel.getRangeAt(0);
      if (!el.contains(range.commonAncestorContainer) || range.toString().trim().length === 0) {
        if (barVisibleRef.current) {
          barVisibleRef.current = false;
          setBar((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        }
        return;
      }

      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        if (barVisibleRef.current) {
          barVisibleRef.current = false;
          setBar((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        }
        return;
      }
      const wrapRect = wrap.getBoundingClientRect();
      const barHalfW = 122;
      const rawLeft = rect.left - wrapRect.left + rect.width / 2;
      const left = Math.max(barHalfW + 2, Math.min(wrapRect.width - barHalfW - 2, rawLeft));
      const relTop = rect.top - wrapRect.top;
      const below = relTop < 44;
      const top = below
        ? Math.min(wrapRect.height - 38, rect.bottom - wrapRect.top + 8)
        : Math.max(4, relTop - 42);

      barVisibleRef.current = true;
      setBar({
        visible: true,
        left,
        top,
        below,
        blockType: fmt.blockType,
        bold: fmt.bold,
        italic: fmt.italic,
        underline: fmt.underline,
        hasLink: fmt.hasLink,
      });
    }, [onFormatStateChange, readFormatState]);

    useEffect(() => {
      const onSelChange = () => refreshSelectionBar();
      document.addEventListener('selectionchange', onSelChange);
      return () => document.removeEventListener('selectionchange', onSelChange);
    }, [refreshSelectionBar]);

    // Roving-tabindex fallback when focusgroup is unsupported
    useEffect(() => {
      const tb = toolbarRef.current;
      if (!tb || 'focusGroup' in HTMLElement.prototype) return;
      const buttons = Array.from(tb.querySelectorAll<HTMLButtonElement>('button'));
      buttons.forEach((b, i) => {
        b.tabIndex = i === 0 ? 0 : -1;
      });
      const onKey = (e: KeyboardEvent) => {
        const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (idx < 0) return;
        let next = -1;
        if (e.key === 'ArrowRight') next = (idx + 1) % buttons.length;
        else if (e.key === 'ArrowLeft') next = (idx - 1 + buttons.length) % buttons.length;
        else if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = buttons.length - 1;
        if (next >= 0) {
          e.preventDefault();
          buttons.forEach((b, i) => {
            b.tabIndex = i === next ? 0 : -1;
          });
          buttons[next]?.focus();
        }
      };
      tb.addEventListener('keydown', onKey);
      return () => tb.removeEventListener('keydown', onKey);
    }, []);

    // 原生 <dialog> 链接弹窗开关同步 + click-outside 降级（Safari/旧 Chromium）
    useEffect(() => {
      const dlg = linkDialogRef.current;
      if (!dlg) return;
      if (linkModal.open) {
        if (!dlg.open) {
          dlg.showModal();
        }
        window.requestAnimationFrame(() => {
          const inp = linkInputRef.current;
          if (inp) {
            inp.focus();
            inp.setSelectionRange(inp.value.length, inp.value.length);
          }
        });
      } else if (dlg.open) {
        dlg.close();
      }
    }, [linkModal.open]);

    const toggleFormat = useCallback(
      (cmd: RichFormatCommand) => {
        const el = editorRef.current;
        if (!el) return;
        el.focus();
        try {
          document.execCommand(cmd, false);
        } catch {
          // ignore
        }
        emitCurrent();
        window.requestAnimationFrame(refreshSelectionBar);
      },
      [emitCurrent, refreshSelectionBar],
    );

    const setBlockType = useCallback(
      (target: RichBlockType) => {
        const el = editorRef.current;
        if (!el) return;
        el.focus();
        const sel = window.getSelection();
        let line =
          sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)
            ? closestLineIn(el, sel.anchorNode)
            : null;

        // 若当前光标落在根文本节点上，先包一层行容器
        if (!line && sel && sel.rangeCount > 0 && sel.anchorNode && sel.anchorNode !== el && el.contains(sel.anchorNode)) {
          const textNode = sel.anchorNode;
          const wrapped = createLineEl(escapeHtml(textNode.textContent ?? ''));
          el.replaceChild(wrapped, textNode);
          line = wrapped;
        }

        if (!line) {
          const nextEl =
            target === 'body'
              ? createLineEl()
              : createHeadingEl(Number(target.slice(1)) as 1 | 2 | 3);
          el.appendChild(nextEl);
          placeCaret(nextEl, true);
          emitCurrent();
          window.requestAnimationFrame(refreshSelectionBar);
          return;
        }

        const currentType = blockTypeOf(line);
        const resolved: RichBlockType = currentType === target && target !== 'body' ? 'body' : target;
        const inner = lineInnerHtml(line);
        const nextEl =
          resolved === 'body'
            ? createLineEl(inner)
            : createHeadingEl(Number(resolved.slice(1)) as 1 | 2 | 3, inner);
        line.replaceWith(nextEl);
        placeCaret(nextEl, true);
        emitCurrent();
        window.requestAnimationFrame(refreshSelectionBar);
      },
      [emitCurrent, refreshSelectionBar],
    );

    const toggleBullet = useCallback(() => {
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      const sel = window.getSelection();
      const line =
        sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)
          ? closestLineIn(el, sel.anchorNode)
          : null;

      if (!line) {
        const b = createBulletEl();
        el.appendChild(b);
        placeCaret(b.querySelector<HTMLElement>('.hmn-rt-bullet-body')!, false);
        emitCurrent();
        window.requestAnimationFrame(refreshSelectionBar);
        return;
      }

      if (line.classList.contains('hmn-rt-bullet')) {
        const plain = createLineEl(lineInnerHtml(line));
        line.replaceWith(plain);
        placeCaret(plain, true);
      } else {
        const b = createBulletEl(lineInnerHtml(line));
        line.replaceWith(b);
        placeCaret(b.querySelector<HTMLElement>('.hmn-rt-bullet-body')!, true);
      }
      emitCurrent();
      window.requestAnimationFrame(refreshSelectionBar);
    }, [emitCurrent, refreshSelectionBar]);

    const insertTodo = useCallback(() => {
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      const sel = window.getSelection();
      const line =
        sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)
          ? closestLineIn(el, sel.anchorNode)
          : null;

      if (!line) {
        const todo = createTodoEl(false);
        el.appendChild(todo);
        placeCaret(todo.querySelector<HTMLElement>('.hmn-rt-todo-body')!, false);
        emitCurrent();
        window.requestAnimationFrame(refreshSelectionBar);
        return;
      }

      if (line.classList.contains('hmn-rt-todo')) {
        const nextTodo = createTodoEl(false);
        line.after(nextTodo);
        placeCaret(nextTodo.querySelector<HTMLElement>('.hmn-rt-todo-body')!, false);
        emitCurrent();
        window.requestAnimationFrame(refreshSelectionBar);
        return;
      }

      const todo = createTodoEl(false, lineInnerHtml(line));
      line.replaceWith(todo);
      placeCaret(todo.querySelector<HTMLElement>('.hmn-rt-todo-body')!, true);
      emitCurrent();
      window.requestAnimationFrame(refreshSelectionBar);
    }, [emitCurrent, refreshSelectionBar]);

    const openLinkDialog = useCallback(() => {
      const el = editorRef.current;
      if (!el) return;
      const sel = window.getSelection();
      let selectedText = '';
      let existingUrl = 'https://';
      if (sel && sel.rangeCount > 0 && el.contains(sel.getRangeAt(0).commonAncestorContainer)) {
        const range = sel.getRangeAt(0);
        savedRangeRef.current = range.cloneRange();
        selectedText = range.toString().trim();
        const anchor = closestAnchorIn(el, range.startContainer);
        if (anchor) {
          existingUrl = anchor.dataset.href || anchor.getAttribute('href') || 'https://';
          if (!selectedText) selectedText = (anchor.textContent ?? '').trim();
        }
      } else {
        savedRangeRef.current = null;
      }
      setBar((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      setLinkModal({ open: true, selectedText, url: existingUrl });
    }, []);

    const closeLinkDialog = useCallback(() => {
      setLinkModal((prev) => ({ ...prev, open: false }));
      window.requestAnimationFrame(() => {
        editorRef.current?.focus();
      });
    }, []);

    const commitLinkDialog = useCallback(() => {
      const safeUrl = sanitizeHref(linkModal.url);
      if (!safeUrl) {
        closeLinkDialog();
        return;
      }
      const el = editorRef.current;
      if (!el) {
        closeLinkDialog();
        return;
      }
      setLinkModal((prev) => ({ ...prev, open: false }));
      el.focus();

      const sel = window.getSelection();
      if (sel && savedRangeRef.current && el.contains(savedRangeRef.current.commonAncestorContainer)) {
        sel.removeAllRanges();
        sel.addRange(savedRangeRef.current);
      }

      const activeRange =
        sel && sel.rangeCount > 0 && el.contains(sel.getRangeAt(0).commonAncestorContainer)
          ? sel.getRangeAt(0)
          : null;

      if (activeRange) {
        const existingAnchor = closestAnchorIn(el, activeRange.startContainer);
        if (existingAnchor) {
          existingAnchor.setAttribute('href', safeUrl);
          existingAnchor.dataset.href = safeUrl;
          existingAnchor.title = safeUrl;
        } else {
          const a = document.createElement('a');
          a.className = 'hmn-rt-link';
          a.setAttribute('href', safeUrl);
          a.dataset.href = safeUrl;
          a.title = safeUrl;
          if (!activeRange.collapsed) {
            const frag = activeRange.extractContents();
            a.appendChild(frag);
          } else {
            a.textContent = linkModal.selectedText || safeUrl;
          }
          activeRange.insertNode(a);
          // 将光标放到链接末尾之外
          const after = document.createRange();
          after.setStartAfter(a);
          after.collapse(true);
          sel?.removeAllRanges();
          sel?.addRange(after);
        }
      } else {
        const line = createLineEl(
          `<a class="hmn-rt-link" href="${escapeAttr(safeUrl)}" data-href="${escapeAttr(safeUrl)}" title="${escapeAttr(safeUrl)}">${escapeHtml(linkModal.selectedText || safeUrl)}</a>`,
        );
        el.appendChild(line);
        placeCaret(line, true);
      }

      savedRangeRef.current = null;
      emitCurrent();
      window.requestAnimationFrame(refreshSelectionBar);
    }, [closeLinkDialog, emitCurrent, linkModal.selectedText, linkModal.url, refreshSelectionBar]);

    useImperativeHandle(
      ref,
      () => ({
        focus: (atEnd = true) => {
          const el = editorRef.current;
          if (!el) return;
          el.focus();
          if (atEnd) placeCaret(el, true);
        },
        setBlockType,
        toggleBullet,
        insertTodo,
        toggleFormat,
        openLinkDialog,
      }),
      [insertTodo, openLinkDialog, setBlockType, toggleBullet, toggleFormat],
    );

    const handleClick = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        const target = e.target as HTMLElement | null;
        const cb = target?.closest<HTMLElement>('[data-cb="1"]');
        if (cb) {
          e.preventDefault();
          e.stopPropagation();
          const row = cb.closest<HTMLElement>('.hmn-rt-todo');
          if (!row) return;
          const nextDone = row.dataset.todo !== 'done';
          row.dataset.todo = nextDone ? 'done' : 'open';
          cb.setAttribute('aria-checked', nextDone ? 'true' : 'false');
          emitCurrent();
          return;
        }
        const anchor = target?.closest<HTMLAnchorElement>('a.hmn-rt-link');
        if (anchor && !e.altKey) {
          const sel = window.getSelection();
          if (!sel || sel.isCollapsed) {
            const href = anchor.dataset.href || anchor.getAttribute('href') || '';
            if (/^https?:\/\//i.test(href)) {
              e.preventDefault();
              e.stopPropagation();
              void system.openUrl(href).catch(() => undefined);
            }
          }
        }
      },
      [emitCurrent],
    );

    const handleInput = useCallback(() => {
      if (composingRef.current) return;
      const el = editorRef.current;
      if (!el) return;

      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && sel.isCollapsed) {
        const anchor = sel.anchorNode;
        const line = closestLineIn(el, anchor);
        const targetNode: Node | null =
          line && !line.classList.contains('hmn-rt-todo') && !line.classList.contains('hmn-rt-bullet')
            ? line
            : !line && anchor?.nodeType === Node.TEXT_NODE && anchor.parentNode === el
              ? anchor
              : null;

        if (targetNode) {
          const txt = (targetNode.textContent ?? '').replace(/\u00A0/g, ' ');
          const todoMatch = txt.match(TODO_TRIGGER_RE);
          const headingMatch = !line?.dataset.heading ? txt.match(HEADING_TRIGGER_RE) : null;
          const bulletMatch = !line?.dataset.heading ? txt.match(BULLET_TRIGGER_RE) : null;

          if (todoMatch) {
            const checked = todoMatch[2] === 'x' || todoMatch[2] === 'X';
            const todo = createTodoEl(checked);
            if (targetNode === line && line) line.replaceWith(todo);
            else el.replaceChild(todo, targetNode);
            placeCaret(todo.querySelector<HTMLElement>('.hmn-rt-todo-body')!, false);
          } else if (headingMatch) {
            const level = headingMatch[1]!.length as 1 | 2 | 3;
            const h = createHeadingEl(level);
            if (targetNode === line && line) line.replaceWith(h);
            else el.replaceChild(h, targetNode);
            placeCaret(h, false);
          } else if (bulletMatch) {
            const b = createBulletEl();
            if (targetNode === line && line) line.replaceWith(b);
            else el.replaceChild(b, targetNode);
            placeCaret(b.querySelector<HTMLElement>('.hmn-rt-bullet-body')!, false);
          }
        }
      }

      emitCurrent();
      window.requestAnimationFrame(refreshSelectionBar);
    }, [emitCurrent, refreshSelectionBar]);

    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.nativeEvent.isComposing || composingRef.current) return;

        if (e.ctrlKey || e.metaKey) {
          const k = e.key.toLowerCase();
          if (!e.shiftKey && !e.altKey && k === 'b') {
            e.preventDefault();
            toggleFormat('bold');
            return;
          }
          if (!e.shiftKey && !e.altKey && k === 'i') {
            e.preventDefault();
            toggleFormat('italic');
            return;
          }
          if (!e.shiftKey && !e.altKey && k === 'u') {
            e.preventDefault();
            toggleFormat('underline');
            return;
          }
          if (!e.shiftKey && !e.altKey && k === 'k') {
            e.preventDefault();
            openLinkDialog();
            return;
          }
          if (e.shiftKey && !e.altKey && k === 'x') {
            e.preventDefault();
            toggleFormat('strikeThrough');
            return;
          }
        }

        const el = editorRef.current;
        if (!el) return;
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return;
        const range = sel.getRangeAt(0);
        const line = closestLineIn(el, range.startContainer);

        // 标题行按 Enter → 下一行切回普通正文
        if (e.key === 'Enter' && !e.shiftKey && line?.dataset.heading) {
          e.preventDefault();
          if (!range.collapsed) range.deleteContents();
          const tailRange = document.createRange();
          tailRange.setStart(range.startContainer, range.startOffset);
          tailRange.setEnd(line, line.childNodes.length);
          const frag = tailRange.extractContents();
          const tmp = document.createElement('div');
          tmp.appendChild(frag);
          if (!line.textContent?.length && !line.querySelector('br')) {
            line.innerHTML = '<br>';
          }
          const nextLine = createLineEl(tmp.innerHTML);
          line.after(nextLine);
          placeCaret(nextLine, false);
          emitCurrent();
          window.requestAnimationFrame(refreshSelectionBar);
          return;
        }

        // 标题行首按 Backspace → 降级为普通正文
        if (e.key === 'Backspace' && line?.dataset.heading && isCaretAtStartOf(line, range)) {
          e.preventDefault();
          const plain = createLineEl(lineInnerHtml(line));
          line.replaceWith(plain);
          placeCaret(plain, false);
          emitCurrent();
          window.requestAnimationFrame(refreshSelectionBar);
          return;
        }

        // 待办 / 无序列表行内按 Enter：空行退出列表，非空行续下一条
        if (
          e.key === 'Enter' &&
          !e.shiftKey &&
          (line?.classList.contains('hmn-rt-todo') || line?.classList.contains('hmn-rt-bullet'))
        ) {
          e.preventDefault();
          const isTodo = line.classList.contains('hmn-rt-todo');
          const bodySel = isTodo ? '.hmn-rt-todo-body' : '.hmn-rt-bullet-body';
          const bodyEl = line.querySelector<HTMLElement>(bodySel);
          if (!bodyEl) return;
          const plainText = (bodyEl.textContent ?? '').trim();
          if (!plainText) {
            const plainLine = createLineEl();
            line.replaceWith(plainLine);
            placeCaret(plainLine, false);
            emitCurrent();
            window.requestAnimationFrame(refreshSelectionBar);
            return;
          }
          if (!range.collapsed) range.deleteContents();
          const tailRange = document.createRange();
          tailRange.setStart(range.startContainer, range.startOffset);
          tailRange.setEnd(bodyEl, bodyEl.childNodes.length);
          const frag = tailRange.extractContents();
          const tmp = document.createElement('div');
          tmp.appendChild(frag);
          if (!bodyEl.textContent?.length && !bodyEl.querySelector('br')) {
            bodyEl.innerHTML = '<br>';
          }
          const nextRow = isTodo ? createTodoEl(false, tmp.innerHTML) : createBulletEl(tmp.innerHTML);
          line.after(nextRow);
          placeCaret(nextRow.querySelector<HTMLElement>(bodySel)!, false);
          emitCurrent();
          window.requestAnimationFrame(refreshSelectionBar);
          return;
        }

        // 待办 / 无序列表行首按 Backspace → 退回普通正文行
        if (
          e.key === 'Backspace' &&
          (line?.classList.contains('hmn-rt-todo') || line?.classList.contains('hmn-rt-bullet'))
        ) {
          const bodyEl =
            line.querySelector<HTMLElement>('.hmn-rt-todo-body') ??
            line.querySelector<HTMLElement>('.hmn-rt-bullet-body');
          if (bodyEl && isCaretAtStartOf(bodyEl, range)) {
            e.preventDefault();
            const plainLine = createLineEl(bodyEl.innerHTML === '<br>' ? '' : bodyEl.innerHTML);
            line.replaceWith(plainLine);
            placeCaret(plainLine, false);
            emitCurrent();
            window.requestAnimationFrame(refreshSelectionBar);
          }
        }
      },
      [emitCurrent, openLinkDialog, refreshSelectionBar, toggleFormat],
    );

    const handlePaste = useCallback(
      (e: React.ClipboardEvent<HTMLDivElement>) => {
        e.preventDefault();
        const text = e.clipboardData.getData('text/plain');
        if (!text) return;
        const normalized = text.replace(/\r\n/g, '\n');
        if (!normalized.includes('\n')) {
          try {
            document.execCommand('insertText', false, normalized);
          } catch {
            // ignore
          }
          emitCurrent();
          return;
        }
        const html = markdownToEditorHtml(normalized);
        try {
          document.execCommand('insertHTML', false, html);
        } catch {
          try {
            document.execCommand('insertText', false, normalized);
          } catch {
            // ignore
          }
        }
        emitCurrent();
      },
      [emitCurrent],
    );

    const isMac = navigator.userAgent.toLowerCase().includes('mac');
    const modKey = isMac ? '⌘' : 'Ctrl+';

    return (
      <div ref={wrapRef} className={`hmn-rt-wrap${className ? ` ${className}` : ''}`}>
        {/* 选区悬浮深色气泡（1:1 复刻视频 H1 H2 H3 | B I U | 🔗） */}
        <div
          ref={toolbarRef}
          role="toolbar"
          aria-label={t('notes.formatToolbar')}
          className={`hmn-rt-bar${bar.visible ? ' is-open' : ''}${bar.below ? ' is-below' : ''}`}
          style={{ left: bar.left, top: bar.top }}
          {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
          onMouseDown={(e) => e.preventDefault()}
        >
          <div role="group" aria-label={t('notes.headingGroup')} className="hmn-rt-bar__group">
            {(['h1', 'h2', 'h3'] as const).map((h) => (
              <button
                key={h}
                type="button"
                className="hmn-rt-bar__btn hmn-rt-bar__btn--h"
                aria-label={h.toUpperCase()}
                aria-pressed={bar.blockType === h}
                title={h.toUpperCase()}
                onClick={() => setBlockType(h)}
              >
                {h.toUpperCase()}
              </button>
            ))}
          </div>
          <span role="separator" aria-orientation="vertical" className="hmn-rt-bar__sep" />
          <div role="group" aria-label={t('notes.formatToolbar')} className="hmn-rt-bar__group">
            <button
              type="button"
              className="hmn-rt-bar__btn hmn-rt-bar__btn--b"
              aria-label={t('notes.formatBold')}
              aria-pressed={bar.bold}
              title={`${t('notes.formatBold')} (${modKey}B)`}
              onClick={() => toggleFormat('bold')}
            >
              B
            </button>
            <button
              type="button"
              className="hmn-rt-bar__btn hmn-rt-bar__btn--i"
              aria-label={t('notes.formatItalic')}
              aria-pressed={bar.italic}
              title={`${t('notes.formatItalic')} (${modKey}I)`}
              onClick={() => toggleFormat('italic')}
            >
              I
            </button>
            <button
              type="button"
              className="hmn-rt-bar__btn hmn-rt-bar__btn--u"
              aria-label={t('notes.formatUnderline')}
              aria-pressed={bar.underline}
              title={`${t('notes.formatUnderline')} (${modKey}U)`}
              onClick={() => toggleFormat('underline')}
            >
              U
            </button>
          </div>
          <span role="separator" aria-orientation="vertical" className="hmn-rt-bar__sep" />
          <button
            type="button"
            className="hmn-rt-bar__btn"
            aria-label={t('notes.addLink')}
            aria-pressed={bar.hasLink}
            title={`${t('notes.addLink')} (${modKey}K)`}
            onClick={openLinkDialog}
          >
            <Link2 size={13.5} strokeWidth={2.1} aria-hidden="true" />
          </button>
        </div>

        <div
          ref={editorRef}
          className={`hmn-rt-editor${isEmpty ? ' is-empty' : ''}`}
          contentEditable
          suppressContentEditableWarning
          spellCheck={false}
          role="textbox"
          aria-multiline="true"
          data-placeholder={placeholder ?? ''}
          style={{ fontFamily, fontSize, fontWeight }}
          onClick={handleClick}
          onInput={handleInput}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            handleInput();
          }}
          onScroll={() => {
            if (bar.visible) refreshSelectionBar();
          }}
          onBlur={() => {
            barVisibleRef.current = false;
            setBar((prev) => (prev.visible ? { ...prev, visible: false } : prev));
            onBlur?.();
          }}
        />

        {/* macOS 风格原生 <dialog> 链接弹窗（1:1 复刻视频 00:14） */}
        <dialog
          ref={linkDialogRef}
          className="hmn-link-dialog"
          aria-labelledby={linkTitleId}
          {...({ closedby: 'any' } as Record<string, string>)}
          onCancel={(e) => {
            e.preventDefault();
            closeLinkDialog();
          }}
          onClick={(e) => {
            // click-outside fallback when closedby="any" is unsupported
            if (e.target === linkDialogRef.current) {
              closeLinkDialog();
            }
          }}
        >
          <form
            className="hmn-link-dialog__form"
            onSubmit={(e) => {
              e.preventDefault();
              commitLinkDialog();
            }}
          >
            <h1 id={linkTitleId} className="hmn-link-dialog__title">
              {linkModal.selectedText
                ? t('notes.linkTitle', { text: linkModal.selectedText })
                : t('notes.addLink')}
            </h1>
            <p className="hmn-link-dialog__sub">{t('notes.linkPrompt')}</p>
            <input
              ref={linkInputRef}
              type="url"
              className="hmn-link-dialog__input"
              value={linkModal.url}
              placeholder="https://example.com"
              onChange={(e) => setLinkModal((prev) => ({ ...prev, url: e.target.value }))}
            />
            <div className="hmn-link-dialog__actions">
              <button
                type="button"
                className="hmn-link-dialog__btn hmn-link-dialog__btn--cancel"
                onClick={closeLinkDialog}
              >
                {t('common.cancel')}
              </button>
              <button type="submit" className="hmn-link-dialog__btn hmn-link-dialog__btn--primary">
                {t('notes.addLink')}
              </button>
            </div>
          </form>
        </dialog>
      </div>
    );
  },
);
