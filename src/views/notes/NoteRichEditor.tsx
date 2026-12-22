// Hold My Notes 风格富文本 + Markdown 实时编辑器：
// - 实时支持标题（# / ## / ###）、无序列表（- / *）、可勾选圆角方框待办（- [ ] / - [x]）、可点击链接（[文本](URL)）
// - 选区悬浮深色气泡：H1 / H2 / H3 | B / I / U | 🔗（点击或 Ctrl/Cmd+K 弹出 macOS 风格原生 <dialog> 链接框）
// - 双向无损序列化为标准 Markdown（完美对接 Obsidian 文件夹实时同步与云同步），兼容中文/日文 IME 组合输入

import './notes-rich-editor.css';

import {
  CheckSquare,
  Clock,
  GripVertical,
  Heading1,
  Heading2,
  Heading3,
  Image as ImageIcon,
  Link2,
  List,
  Mic,
  Minus,
  Timer,
} from 'lucide-react';
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { system } from '@/lib/ipc';
import { closeTopLayerDialog, useRecedeBackdrop } from '@/lib/motion';
import type { KnownAppEntry, NoteTrigger } from '@/lib/types';

import { parseInlineTodoSegments } from './noteMarkdown';
import { syncCanvasTextAvoidance, type CanvasObstacleBox } from './noteCanvasAvoidance';
import { syncTodoScribbleOverlays } from './noteSketchStrike';
import {
  findInlineTriggerSpans,
  formatClockMarginalia,
  formatCountdownDigits,
  formatOverdueElapsed,
  getGhostSuggestions,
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

export interface NoteRichEditorHandle {
  focus: (atEnd?: boolean) => void;
  setBlockType: (block: RichBlockType) => void;
  toggleBullet: () => void;
  insertTodo: () => void;
  toggleFormat: (cmd: RichFormatCommand) => void;
  openLinkDialog: () => void;
  scrollToTrigger: (triggerId: string) => void;
}

export interface NoteRichEditorProps {
  value: string;
  fontFamily: string;
  fontSize: number;
  fontWeight?: number;
  placeholder?: string;
  className?: string;
  triggers?: NoteTrigger[];
  knownApps?: KnownAppEntry[];
  onRequestKnownApps?: () => void;
  onTriggerAction?: (
    id: string,
    action: 'pause' | 'resume' | 'snooze' | 'complete' | 'rearm' | 'dismiss',
    deltaMs?: number,
  ) => void;
  onPasteImages?: (files: File[]) => void;
  /** 自由画布上的图片/语音块障碍矩形列表，驱动原生编辑文本动态避让与行间让位 */
  canvasObstacles?: CanvasObstacleBox[];
  /** 是否开启输入 `/` 唤出命令块菜单（默认 false，保持旧版便签零改动） */
  enableSlashMenu?: boolean;
  /** `/` 命令块触发图片/语音等外部能力时的回调 */
  onSlashAction?: (action: 'image' | 'voice') => void;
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

interface GhostState {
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

interface TriggerHoverBarState {
  visible: boolean;
  left: number;
  top: number;
  below: boolean;
  align: 'left' | 'center' | 'right';
  trigger: NoteTrigger;
  isTodoLine: boolean;
  tokenKey: string;
}

interface BlockDragVisualState {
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

interface HoveredBlockGrip {
  top: number;
  height: number;
  isTodo: boolean;
}

type LineDropPlan =
  | { kind: 'before' | 'after'; targetLine: HTMLElement }
  | { kind: 'inline-append'; targetLine: HTMLElement }
  | { kind: 'split'; targetLine: HTMLElement; range: Range };

interface SlashState {
  visible: boolean;
  left: number;
  top: number;
  above: boolean;
  query: string;
  rawToken: string;
  index: number;
}

type SlashCommandId =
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

interface SlashCommandDef {
  id: SlashCommandId;
  labelKey: string;
  descKey: string;
  keywords: string[];
  icon: typeof CheckSquare;
  shortcut?: string;
}

const SLASH_CMD_RE = /(?:^|[\s\u00A0])(\/([^\s/]{0,20}))$/;

const SLASH_COMMANDS: SlashCommandDef[] = [
  { id: 'todo', labelKey: 'notes.slash.todo', descKey: 'notes.slash.todoDesc', keywords: ['todo', 'task', 'check', '待办', '任务', '清单', 'db'], icon: CheckSquare, shortcut: '[ ]' },
  { id: 'reminder', labelKey: 'notes.slash.reminder', descKey: 'notes.slash.reminderDesc', keywords: ['time', 'remind', 'alarm', 'clock', 'at', '提醒', '定时', '倒计时', '闹钟', '@'], icon: Clock, shortcut: '@' },
  { id: 'pomodoro', labelKey: 'notes.slash.pomodoro', descKey: 'notes.slash.pomodoroDesc', keywords: ['pomodoro', 'focus', 'timer', '25', '番茄', '专注', '计时'], icon: Timer, shortcut: '25m' },
  { id: 'image', labelKey: 'notes.slash.image', descKey: 'notes.slash.imageDesc', keywords: ['image', 'img', 'photo', 'pic', '图片', '照片', '插图'], icon: ImageIcon },
  { id: 'voice', labelKey: 'notes.slash.voice', descKey: 'notes.slash.voiceDesc', keywords: ['voice', 'audio', 'mic', 'record', '语音', '录音', '转录'], icon: Mic },
  { id: 'h1', labelKey: 'notes.slash.heading1', descKey: 'notes.slash.heading1Desc', keywords: ['h1', 'heading1', 'title', '大标题', '标题1', 'bt1'], icon: Heading1, shortcut: '#' },
  { id: 'h2', labelKey: 'notes.slash.heading2', descKey: 'notes.slash.heading2Desc', keywords: ['h2', 'heading2', '中标题', '标题2', 'bt2'], icon: Heading2, shortcut: '##' },
  { id: 'h3', labelKey: 'notes.slash.heading3', descKey: 'notes.slash.heading3Desc', keywords: ['h3', 'heading3', '小标题', '标题3', 'bt3'], icon: Heading3, shortcut: '###' },
  { id: 'bullet', labelKey: 'notes.slash.bullet', descKey: 'notes.slash.bulletDesc', keywords: ['bullet', 'list', 'ul', '列表', '无序'], icon: List, shortcut: '-' },
  { id: 'link', labelKey: 'notes.slash.link', descKey: 'notes.slash.linkDesc', keywords: ['link', 'url', 'href', '链接', '网址'], icon: Link2 },
  { id: 'divider', labelKey: 'notes.slash.divider', descKey: 'notes.slash.dividerDesc', keywords: ['divider', 'hr', 'line', '分割', '分隔线'], icon: Minus, shortcut: '---' },
];

const GHOST_AT_RE =
  /(?:^|[\s(（[【,，])(@(?:(?:番茄|明天|今晚|到明天|下午|晚上)\s+[^\s]*|[^\s]*))$/i;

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

function buildInlineTodoHtml(done: boolean, innerHtml: string): string {
  return `<span class="hmn-rt-inline-todo" data-inline-todo="1" data-todo="${done ? 'done' : 'open'}"><span class="hmn-rt-cb hmn-rt-cb--inline" contenteditable="false" data-cb="1" role="checkbox" aria-checked="${done ? 'true' : 'false'}"></span><span class="hmn-rt-inline-todo-body">${innerHtml || '\u200B'}</span></span>`;
}

function createInlineTodoEl(done: boolean, innerHtml: string): HTMLSpanElement {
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

function lineWithInlineTodosToHtml(rawLine: string): string {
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

function serializeInline(node: Node): string {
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
function normalizeCaretInLine(root: HTMLElement): void {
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
  // 光标跑到了 .hmn-rt-todo 外壳或勾选框/涂划 SVG 节点上 → 立刻归位到正文区起点
  placeCaret(bodyEl, false);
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

function renderRollingDigitsInto(container: HTMLElement, text: string, prevText: string) {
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

function updateLiveTriggerElement(el: HTMLElement, trig: NoteTrigger, nowMs: number) {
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

export const NoteRichEditor = forwardRef<NoteRichEditorHandle, NoteRichEditorProps>(
  function NoteRichEditor(
    {
      value,
      fontFamily,
      fontSize,
      fontWeight = 400,
      placeholder,
      className,
      triggers,
      knownApps,
      onRequestKnownApps,
      onTriggerAction,
      onPasteImages,
      canvasObstacles,
      enableSlashMenu = false,
      onSlashAction,
      onChange,
      onBlur,
      onFormatStateChange,
    },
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
    const triggersRef = useRef<NoteTrigger[]>(triggers ?? []);
    triggersRef.current = triggers ?? [];
    const knownAppsRef = useRef<KnownAppEntry[]>(knownApps ?? []);
    knownAppsRef.current = knownApps ?? [];
    const onRequestKnownAppsRef = useRef(onRequestKnownApps);
    onRequestKnownAppsRef.current = onRequestKnownApps;
    const onTriggerActionRef = useRef(onTriggerAction);
    onTriggerActionRef.current = onTriggerAction;
    const onPasteImagesRef = useRef(onPasteImages);
    onPasteImagesRef.current = onPasteImages;
    const canvasObstaclesRef = useRef<CanvasObstacleBox[]>(canvasObstacles ?? []);
    canvasObstaclesRef.current = canvasObstacles ?? [];
    const enableSlashMenuRef = useRef(enableSlashMenu);
    enableSlashMenuRef.current = enableSlashMenu;
    const onSlashActionRef = useRef(onSlashAction);
    onSlashActionRef.current = onSlashAction;
    const slashDismissedTokenRef = useRef<string | null>(null);
    const slashMenuRef = useRef<HTMLDivElement>(null);
    const [slash, setSlash] = useState<SlashState>({
      visible: false,
      left: 0,
      top: 0,
      above: false,
      query: '',
      rawToken: '',
      index: 0,
    });
    const slashRef = useRef<SlashState>(slash);
    slashRef.current = slash;
    useEffect(() => {
      if (!slash.visible) return;
      const activeEl = slashMenuRef.current?.querySelector<HTMLElement>('.hmn-slash-menu__item.is-active');
      activeEl?.scrollIntoView({ block: 'nearest' });
    }, [slash.index, slash.visible]);
    const ghostDismissedTokenRef = useRef<string | null>(null);
    const inkMorphTimerRef = useRef<number | null>(null);
    const editingRawKeyRef = useRef<string | null>(null);
    const suppressNextClickRef = useRef(false);
    const trigHoverInTimerRef = useRef<number | null>(null);
    const trigHoverOutTimerRef = useRef<number | null>(null);
    const hoveredTrigElRef = useRef<HTMLElement | null>(null);
    const dropRangeRef = useRef<Range | null>(null);
    const hoveredLineElRef = useRef<HTMLElement | null>(null);
    const lineDropPlanRef = useRef<LineDropPlan | null>(null);
    const scribbleSettleTimerRef = useRef<number | null>(null);
    const [blockGrip, setBlockGrip] = useState<HoveredBlockGrip | null>(null);

    const [ghost, setGhost] = useState<GhostState>({
      visible: false,
      left: 0,
      top: 0,
      floating: false,
      above: false,
      typedWithAt: '',
      suggestions: [],
      index: 0,
      swapGen: 0,
    });
    const ghostRef = useRef<GhostState>(ghost);
    ghostRef.current = ghost;

    const [trigBar, setTrigBar] = useState<TriggerHoverBarState | null>(null);
    const [dragVis, setDragVis] = useState<BlockDragVisualState>({
      active: false,
      kind: 'text',
      todoDone: false,
      label: '',
      ghostX: 0,
      ghostY: 0,
      tiltDeg: 0,
      caret: null,
      inlineSlot: null,
      dropLine: null,
    });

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

    // 外部变更同步进 DOM；打字或仅因附件编解码裁去末尾空白时跳过，避免重建 DOM 导致光标跳回首行
    useEffect(() => {
      const el = editorRef.current;
      if (!el) return;
      if (lastEmittedRef.current === value) return;
      const isFocused = document.activeElement === el || el.contains(document.activeElement);
      if (
        isFocused &&
        lastEmittedRef.current !== null &&
        lastEmittedRef.current.replace(/[ \t\r\n]+$/u, '') === value.replace(/[ \t\r\n]+$/u, '')
      ) {
        lastEmittedRef.current = value;
        return;
      }
      el.innerHTML = markdownToEditorHtml(value);
      lastEmittedRef.current = value;
      setBar((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      window.requestAnimationFrame(() => {
        if (editorRef.current) {
          syncCanvasTextAvoidance(editorRef.current, canvasObstaclesRef.current);
          syncTodoScribbleOverlays(editorRef.current);
        }
      });
    }, [value]);

    // 自由画布图片/语音块变化时实时重算编辑区避让；手写划掉延迟至 140ms CSS 过渡稳定后再同步，杜绝拖拽期每帧强制回流
    useEffect(() => {
      const el = editorRef.current;
      if (!el) return;
      syncCanvasTextAvoidance(el, canvasObstacles ?? []);
      if (scribbleSettleTimerRef.current !== null) {
        window.clearTimeout(scribbleSettleTimerRef.current);
      }
      scribbleSettleTimerRef.current = window.setTimeout(() => {
        scribbleSettleTimerRef.current = null;
        if (editorRef.current) syncTodoScribbleOverlays(editorRef.current);
      }, 155);
      return () => {
        if (scribbleSettleTimerRef.current !== null) {
          window.clearTimeout(scribbleSettleTimerRef.current);
          scribbleSettleTimerRef.current = null;
        }
      };
    }, [canvasObstacles, fontSize, fontWeight]);

    // 容器尺寸变化时合帧重测避让排版与已完成待办手写潦草笔迹长度
    useEffect(() => {
      const el = editorRef.current;
      if (!el || typeof ResizeObserver === 'undefined') return;
      let roRaf: number | null = null;
      const ro = new ResizeObserver(() => {
        if (roRaf !== null) return;
        roRaf = window.requestAnimationFrame(() => {
          roRaf = null;
          if (!el.isConnected) return;
          syncCanvasTextAvoidance(el, canvasObstaclesRef.current);
          syncTodoScribbleOverlays(el);
        });
      });
      ro.observe(el);
      return () => {
        if (roRaf !== null) window.cancelAnimationFrame(roRaf);
        ro.disconnect();
      };
    }, []);

    const emitCurrent = useCallback(() => {
      const el = editorRef.current;
      if (!el) return;
      const md = editorDomToMarkdown(el);
      lastEmittedRef.current = md;
      onChange(md);
    }, [onChange]);

    /** 将非光标所在行的合法 `@` 词条平滑升华为活字墨迹（绝不折叠成胶囊，绝不打断当前正在编辑的词）。 */
    const decorateLivingTokens = useCallback(() => {
      const el = editorRef.current;
      if (!el || composingRef.current) return;
      const activeTriggers = triggersRef.current;
      const triggerByKey = new Map(activeTriggers.map((tr) => [tr.tokenKey, tr]));
      const apps = knownAppsRef.current;
      const nowMs = Date.now();

      const sel = window.getSelection();
      const caretNode =
        sel && sel.rangeCount > 0 && el.contains(sel.anchorNode) ? sel.anchorNode : null;

      // 1) 先移除已失效或被勾选 `[x]` 行里的旧活字包裹
      for (const span of Array.from(el.querySelectorAll<HTMLElement>('.hmn-rt-trig'))) {
        const line = closestLineIn(el, span);
        const key = span.dataset.trigKey ?? '';
        const trig = triggerByKey.get(key);
        const isCheckedTodo = line?.classList.contains('hmn-rt-todo') && line.dataset.todo === 'done';
        if (!trig || isCheckedTodo || editingRawKeyRef.current === key) {
          const raw = span.dataset.trigRaw ?? span.textContent ?? '';
          span.replaceWith(document.createTextNode(raw));
          continue;
        }
        updateLiveTriggerElement(span, trig, nowMs);
      }

      if (activeTriggers.length === 0) return;

      // 2) 扫描尚未包裹的纯文本节点，仅包裹不在光标下的合法 `@` 词条
      const occurrence = new Map<string, number>();
      const lines = Array.from(el.children) as HTMLElement[];
      for (const line of lines) {
        if (line.classList.contains('hmn-rt-todo') && line.dataset.todo === 'done') continue;
        const container =
          line.querySelector<HTMLElement>('.hmn-rt-todo-body') ??
          line.querySelector<HTMLElement>('.hmn-rt-bullet-body') ??
          line;

        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        const textNodes: Text[] = [];
        let cur = walker.nextNode();
        while (cur) {
          const tNode = cur as Text;
          const parentEl = tNode.parentElement;
          if (parentEl && !parentEl.closest('.hmn-rt-trig, a, code, .hmn-rt-ink-fresh')) {
            textNodes.push(tNode);
          }
          cur = walker.nextNode();
        }

        // 先统计本行已有包裹的 occurrence 计数，保证 tokenKey 与 extractNoteTriggerSpecs 严格对齐
        for (const existing of Array.from(container.querySelectorAll<HTMLElement>('.hmn-rt-trig'))) {
          const k = existing.dataset.trigKey ?? '';
          const hash = k.lastIndexOf('#');
          if (hash > 0) {
            const base = k.slice(0, hash);
            const n = Number(k.slice(hash + 1));
            occurrence.set(base, Math.max(occurrence.get(base) ?? 0, n + 1));
          }
        }

        for (const tNode of textNodes) {
          // 光标正落在该文本节点中时，暂缓替换，避免打字期间光标跳动
          if (caretNode && caretNode === tNode) continue;
          const rawText = tNode.data;
          if (!rawText.includes('@')) continue;
          const spans = findInlineTriggerSpans(rawText, apps, nowMs);
          if (spans.length === 0) continue;

          const frag = document.createDocumentFragment();
          let cursor = 0;
          let replacedAny = false;

          for (const sp of spans) {
            const base = `${sp.parsed.kind}:${sp.parsed.rawToken.toLowerCase()}`;
            const idx = occurrence.get(base) ?? 0;
            occurrence.set(base, idx + 1);
            const key = `${base}#${idx}`;
            const trig = triggerByKey.get(key);
            if (!trig || editingRawKeyRef.current === key) continue;

            if (sp.start > cursor) {
              frag.appendChild(document.createTextNode(rawText.slice(cursor, sp.start)));
            }

            const wrapper = document.createElement('span');
            wrapper.dataset.trigKey = key;
            wrapper.dataset.trigId = trig.id;
            wrapper.dataset.trigKind = trig.kind;

            if (trig.kind === 'countdown' || trig.kind === 'pomodoro') {
              wrapper.className = 'hmn-rt-trig hmn-rt-trig--cd is-morph-in';
              wrapper.contentEditable = 'false';
              wrapper.dataset.trigRaw = sp.parsed.rawToken;
              const digits = document.createElement('span');
              digits.className = 'hmn-rt-trig__digits';
              const inkbar = document.createElement('span');
              inkbar.className = 'hmn-rt-trig__inkbar';
              wrapper.append(digits, inkbar);
            } else {
              wrapper.className = `hmn-rt-trig hmn-rt-trig--${trig.kind}`;
              const grip = document.createElement('span');
              grip.className = 'hmn-rt-trig__grip';
              grip.contentEditable = 'false';
              grip.dataset.trigMeta = '1';
              grip.dataset.trigGrip = '1';
              grip.textContent = '⋮';
              const textSpan = document.createElement('span');
              textSpan.className = 'hmn-rt-trig__raw';
              textSpan.textContent = sp.parsed.rawToken;
              const meta = document.createElement('span');
              meta.className = 'hmn-rt-trig__meta is-empty';
              meta.contentEditable = 'false';
              meta.dataset.trigMeta = '1';
              wrapper.append(grip, textSpan, meta);
            }

            updateLiveTriggerElement(wrapper, trig, nowMs);
            frag.appendChild(wrapper);
            cursor = sp.end;
            replacedAny = true;
          }

          if (replacedAny) {
            if (cursor < rawText.length) {
              frag.appendChild(document.createTextNode(rawText.slice(cursor)));
            }
            tNode.replaceWith(frag);
          }
        }
      }
    }, []);

    // 触发器列表变化时，同步刷新活字状态
    useEffect(() => {
      decorateLivingTokens();
    }, [triggers, knownApps, decorateLivingTokens]);

    // 仅当存在运行中或已到期未打勾的定时/倒计时触发器时启动 1 秒轻量 DOM 活字滴答（无定时项时 0 定时器）
    useEffect(() => {
      const hasLiveTimed = (triggers ?? []).some(
        (tr) =>
          (tr.kind === 'countdown' || tr.kind === 'pomodoro' || tr.kind === 'clock') &&
          (tr.status === 'armed' || tr.status === 'snoozed' || tr.status === 'fired') &&
          !tr.paused &&
          (tr.fireAtMs !== null || tr.firedAtMs !== null),
      );
      if (!hasLiveTimed) return;
      const timer = window.setInterval(() => {
        const el = editorRef.current;
        if (!el) return;
        const map = new Map(triggersRef.current.map((tr) => [tr.tokenKey, tr]));
        const nowMs = Date.now();
        for (const span of Array.from(el.querySelectorAll<HTMLElement>('.hmn-rt-trig'))) {
          const trig = map.get(span.dataset.trigKey ?? '');
          if (trig) updateLiveTriggerElement(span, trig, nowMs);
        }
      }, 1000);
      return () => window.clearInterval(timer);
    }, [triggers]);

    /** 根据当前光标位置刷新行内 `@` 幽灵联想（零弹窗，半透明文字紧跟光标）。 */
    const refreshGhostAtCaret = useCallback(() => {
      const el = editorRef.current;
      const wrap = wrapRef.current;
      if (!el || !wrap || composingRef.current) {
        setGhost((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || !sel.isCollapsed || !el.contains(sel.anchorNode)) {
        setGhost((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      const range = sel.getRangeAt(0);
      const node = range.startContainer;
      if (node.nodeType !== Node.TEXT_NODE) {
        setGhost((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      const textBefore = (node.textContent ?? '').slice(0, range.startOffset).replace(/\u00A0/g, ' ');
      const m = textBefore.match(GHOST_AT_RE);
      if (!m) {
        ghostDismissedTokenRef.current = null;
        setGhost((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      const typedWithAt = m[1]!;
      if (ghostDismissedTokenRef.current === typedWithAt) {
        return;
      }
      ghostDismissedTokenRef.current = null;
      // 首次检测到 `@` 时按需懒加载/刷新一次已记忆窗口列表（后端 30s 节流，绝不轮询）
      onRequestKnownAppsRef.current?.();

      const suggestions = getGhostSuggestions(typedWithAt, knownAppsRef.current);
      if (suggestions.length === 0) {
        setGhost((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }

      const rect = range.getBoundingClientRect();
      const wrapRect = wrap.getBoundingClientRect();
      if (rect.height === 0 && rect.width === 0) {
        setGhost((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }

      // 检测当前行光标后方是否已有文字（如 `@到12点| 吃饭`）：
      // 若有后置文字，自动脱离行内基线浮到下一行/上一行纸面轻提示条，彻底杜绝文字重叠遮挡！
      const lineEl = closestLineIn(el, node);
      const trailingProbe = document.createRange();
      trailingProbe.setStart(range.startContainer, range.startOffset);
      if (lineEl) {
        const bodyContainer =
          lineEl.querySelector<HTMLElement>('.hmn-rt-todo-body') ??
          lineEl.querySelector<HTMLElement>('.hmn-rt-bullet-body') ??
          lineEl;
        trailingProbe.setEnd(bodyContainer, bodyContainer.childNodes.length);
      } else {
        trailingProbe.setEnd(node, (node.textContent ?? '').length);
      }
      const hasTrailingText = trailingProbe.toString().trim().length > 0;

      const rawLeft = Math.round(rect.right - wrapRect.left);
      const rawTop = Math.round(rect.top - wrapRect.top);
      const spaceBelow = wrapRect.bottom - rect.bottom;
      const above = hasTrailingText && spaceBelow < 34 && rect.top - wrapRect.top > 30;
      const left = hasTrailingText
        ? Math.max(2, Math.min(rawLeft - 24, Math.max(2, wrapRect.width - 196)))
        : rawLeft;
      const top = hasTrailingText
        ? above
          ? Math.round(rect.top - wrapRect.top - 26)
          : Math.round(rect.bottom - wrapRect.top + 4)
        : rawTop;

      setGhost((prev) => {
        const sameTyped = prev.visible && prev.typedWithAt === typedWithAt;
        const nextIdx = sameTyped ? Math.min(prev.index, suggestions.length - 1) : 0;
        return {
          visible: true,
          left,
          top,
          floating: hasTrailingText,
          above,
          typedWithAt,
          suggestions,
          index: nextIdx,
          swapGen: sameTyped ? prev.swapGen : prev.swapGen + 1,
        };
      });
    }, []);

    /** 按 Enter 落墨确认当前幽灵联想（手写感从左到右晕开，随后平滑流变为活字）。 */
    // 记忆应用快照返回后，若光标正处于 `@` 输入态则立即补全软件缩写建议
    useEffect(() => {
      if (knownApps && knownApps.length > 0 && ghostRef.current.visible) {
        refreshGhostAtCaret();
      }
    }, [knownApps, refreshGhostAtCaret]);

    const commitGhostSuggestion = useCallback(() => {
      const g = ghostRef.current;
      const el = editorRef.current;
      if (!g.visible || !el) return false;
      const picked = g.suggestions[g.index];
      if (!picked) return false;

      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || !sel.isCollapsed || !el.contains(sel.anchorNode)) {
        return false;
      }
      const range = sel.getRangeAt(0);
      const node = range.startContainer;
      if (node.nodeType !== Node.TEXT_NODE) return false;

      const textNode = node as Text;
      const offset = range.startOffset;
      const before = textNode.data.slice(0, offset);
      const startIdx = before.length - g.typedWithAt.length;
      if (startIdx < 0) return false;

      const prefix = before.slice(0, startIdx);
      const after = textNode.data.slice(offset);

      const parent = textNode.parentNode;
      if (!parent) return false;

      // 拆分为：前文 + 手写落墨过渡 span + 尾随空格与后文（光标落在空格后，天然离开词条范围）
      const frag = document.createDocumentFragment();
      if (prefix) frag.appendChild(document.createTextNode(prefix));

      const fresh = document.createElement('span');
      fresh.className = 'hmn-rt-ink-fresh';
      fresh.dataset.inkFresh = '1';
      fresh.textContent = picked.fullToken;
      frag.appendChild(fresh);

      const trailingSpace = after.startsWith(' ') ? after : ` ${after}`;
      const afterNode = document.createTextNode(trailingSpace);
      frag.appendChild(afterNode);

      parent.replaceChild(frag, textNode);

      const nextRange = document.createRange();
      nextRange.setStart(afterNode, 1);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);

      editingRawKeyRef.current = null;
      setGhost((prev) => ({ ...prev, visible: false }));
      emitCurrent();

      // 手写落墨描边完成后（~520ms），拆掉临时 span 并让倒计时顺滑流变为活字数字
      if (inkMorphTimerRef.current !== null) {
        window.clearTimeout(inkMorphTimerRef.current);
      }
      inkMorphTimerRef.current = window.setTimeout(() => {
        inkMorphTimerRef.current = null;
        if (fresh.isConnected) {
          fresh.replaceWith(document.createTextNode(fresh.textContent ?? picked.fullToken));
        }
        decorateLivingTokens();
      }, 520);
      return true;
    }, [decorateLivingTokens, emitCurrent]);

    useEffect(() => {
      return () => {
        if (inkMorphTimerRef.current !== null) {
          window.clearTimeout(inkMorphTimerRef.current);
        }
        if (trigHoverInTimerRef.current !== null) {
          window.clearTimeout(trigHoverInTimerRef.current);
        }
        if (trigHoverOutTimerRef.current !== null) {
          window.clearTimeout(trigHoverOutTimerRef.current);
        }
      };
    }, []);

    const clearTrigHoverTimers = useCallback(() => {
      if (trigHoverInTimerRef.current !== null) {
        window.clearTimeout(trigHoverInTimerRef.current);
        trigHoverInTimerRef.current = null;
      }
      if (trigHoverOutTimerRef.current !== null) {
        window.clearTimeout(trigHoverOutTimerRef.current);
        trigHoverOutTimerRef.current = null;
      }
    }, []);

    const openTrigHoverBar = useCallback((trigEl: HTMLElement) => {
      const wrap = wrapRef.current;
      const el = editorRef.current;
      if (!wrap || !el) return;
      const key = trigEl.dataset.trigKey ?? '';
      const trig = triggersRef.current.find((tr) => tr.tokenKey === key);
      if (!trig) return;
      const rect = trigEl.getBoundingClientRect();
      const wrapRect = wrap.getBoundingClientRect();
      const line = closestLineIn(el, trigEl);
      const isTodoLine = Boolean(line?.classList.contains('hmn-rt-todo'));
      const below = rect.top - wrapRect.top < 36;
      const centerX = rect.left - wrapRect.left + rect.width / 2;
      let align: 'left' | 'center' | 'right' = 'center';
      let left = centerX;
      if (centerX < 92) {
        align = 'left';
        left = Math.max(0, rect.left - wrapRect.left);
      } else if (wrapRect.width - centerX < 92) {
        align = 'right';
        left = Math.min(wrapRect.width, rect.right - wrapRect.left);
      }
      const top = below ? rect.bottom - wrapRect.top + 5 : rect.top - wrapRect.top - 5;
      hoveredTrigElRef.current = trigEl;
      setTrigBar({
        visible: true,
        left: Math.round(left),
        top: Math.round(top),
        below,
        align,
        trigger: trig,
        isTodoLine,
        tokenKey: key,
      });
    }, []);

    const scheduleCloseTrigHoverBar = useCallback(() => {
      clearTrigHoverTimers();
      trigHoverOutTimerRef.current = window.setTimeout(() => {
        trigHoverOutTimerRef.current = null;
        hoveredTrigElRef.current = null;
        setTrigBar(null);
      }, 170);
    }, [clearTrigHoverTimers]);

    /** 将时间块所在行一键转为可勾选待办事项（`- [ ] ...`），保留原有时间块与事项文字。 */
    const convertTriggerLineToTodo = useCallback(
      (tokenKey: string) => {
        const el = editorRef.current;
        if (!el) return;
        const trigEl = el.querySelector<HTMLElement>(
          `.hmn-rt-trig[data-trig-key="${CSS.escape(tokenKey)}"]`,
        );
        const line = trigEl ? closestLineIn(el, trigEl) : null;
        if (!line || line.classList.contains('hmn-rt-todo')) return;
        const innerHtml = lineInnerHtml(line);
        const todo = createTodoEl(false, innerHtml);
        line.replaceWith(todo);
        setTrigBar(null);
        emitCurrent();
        window.requestAnimationFrame(decorateLivingTokens);
      },
      [decorateLivingTokens, emitCurrent],
    );

    /** 将待办勾选完成并同步完成对应触发器（停止逾期计数）。 */
    const completeTriggerInEditor = useCallback(
      (tokenKey: string, triggerId: string) => {
        const el = editorRef.current;
        if (el) {
          const trigEl = el.querySelector<HTMLElement>(
            `.hmn-rt-trig[data-trig-key="${CSS.escape(tokenKey)}"]`,
          );
          const line = trigEl ? closestLineIn(el, trigEl) : null;
          if (line?.classList.contains('hmn-rt-todo') && line.dataset.todo !== 'done') {
            line.dataset.todo = 'done';
            const cb = line.querySelector<HTMLElement>('[data-cb="1"]');
            cb?.setAttribute('aria-checked', 'true');
            syncTodoScribbleOverlays(el, line);
            emitCurrent();
          }
        }
        setTrigBar(null);
        onTriggerActionRef.current?.(triggerId, 'complete');
      },
      [emitCurrent],
    );

    /** 展开时间块进入行内原文编辑态。 */
    const editTriggerInPlace = useCallback(
      (tokenKey: string) => {
        const el = editorRef.current;
        if (!el) return;
        const trigEl = el.querySelector<HTMLElement>(
          `.hmn-rt-trig[data-trig-key="${CSS.escape(tokenKey)}"]`,
        );
        if (!trigEl) return;
        setTrigBar(null);
        if (trigEl.classList.contains('hmn-rt-trig--cd')) {
          const raw = trigEl.dataset.trigRaw ?? '';
          editingRawKeyRef.current = tokenKey;
          const textNode = document.createTextNode(raw);
          trigEl.replaceWith(textNode);
          const sel = window.getSelection();
          if (sel) {
            const r = document.createRange();
            r.setStart(textNode, raw.length);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);
          }
          el.focus();
          window.requestAnimationFrame(refreshGhostAtCaret);
        } else {
          const rawSpan = trigEl.querySelector<HTMLElement>('.hmn-rt-trig__raw') ?? trigEl;
          el.focus();
          placeCaret(rawSpan, true);
          window.requestAnimationFrame(refreshGhostAtCaret);
        }
      },
      [refreshGhostAtCaret],
    );

    const caretRangeFromPointCompat = useCallback((x: number, y: number): Range | null => {
      const doc = document as Document & {
        caretRangeFromPoint?: (px: number, py: number) => Range | null;
        caretPositionFromPoint?: (
          px: number,
          py: number,
        ) => { offsetNode: Node; offset: number } | null;
      };
      if (typeof doc.caretRangeFromPoint === 'function') {
        return doc.caretRangeFromPoint(x, y);
      }
      if (typeof doc.caretPositionFromPoint === 'function') {
        const pos = doc.caretPositionFromPoint(x, y);
        if (pos) {
          const r = document.createRange();
          r.setStart(pos.offsetNode, pos.offset);
          r.collapse(true);
          return r;
        }
      }
      return null;
    }, []);

    /** 拖拽任意内容块（独立待办 / 行内待办 / 列表 / 标题 / 正文行）：支持把待办放到文字后面同行显示，或拖回行缝升级为独立行。 */
    const startBlockLineDrag = useCallback(
      (
        sourceLine: HTMLElement,
        startX: number,
        startY: number,
        fromGrip: boolean,
        inlineTodoSource?: HTMLElement | null,
      ) => {
        const el = editorRef.current;
        const wrap = wrapRef.current;
        if (!el || !wrap || !el.contains(sourceLine)) return;

        const isTodoDrag =
          Boolean(inlineTodoSource) || sourceLine.classList.contains('hmn-rt-todo');
        const isBullet = !inlineTodoSource && sourceLine.classList.contains('hmn-rt-bullet');
        const dragVisualEl = inlineTodoSource ?? sourceLine;
        const todoDone = isTodoDrag && dragVisualEl.dataset.todo === 'done';
        const rawBody =
          (inlineTodoSource
            ? inlineTodoSource.querySelector<HTMLElement>('.hmn-rt-inline-todo-body')?.textContent
            : sourceLine.querySelector<HTMLElement>('.hmn-rt-todo-body, .hmn-rt-bullet-body')
                ?.textContent ?? sourceLine.textContent) ?? '';
        const cleanBody = rawBody.replace(/\u200B/g, '').trim();
        const snippet = cleanBody.slice(0, 22) || (isTodoDrag ? '待办事项' : '空行');
        const displayLabel = `${snippet}${cleanBody.length > 22 ? '…' : ''}`;
        const slipKind: BlockDragVisualState['kind'] = isTodoDrag
          ? 'todo'
          : isBullet
            ? 'bullet'
            : 'text';

        const srcRect = dragVisualEl.getBoundingClientRect();
        const grabOffsetX = Math.max(
          10,
          Math.min(Math.max(18, Math.min(180, srcRect.width - 10)), startX - srcRect.left),
        );
        const grabOffsetY = Math.max(
          8,
          Math.min(Math.max(14, srcRect.height - 6), startY - srcRect.top),
        );

        let dragging = false;
        let prevClientX = startX;
        let tiltDeg = 0;
        let tiltDecayTimer: number | null = null;
        let dragVisRaf: number | null = null;
        let pendingDragVis: BlockDragVisualState | null = null;
        let partedLine: HTMLElement | null = null;
        lineDropPlanRef.current = null;

        const flushDragVis = (next: BlockDragVisualState) => {
          pendingDragVis = next;
          if (dragVisRaf !== null) return;
          dragVisRaf = window.requestAnimationFrame(() => {
            dragVisRaf = null;
            if (pendingDragVis) {
              setDragVis(pendingDragVis);
              pendingDragVis = null;
            }
          });
        };

        const clearPartedLine = () => {
          if (partedLine) {
            partedLine.classList.remove('is-drop-above', 'is-drop-below');
            partedLine = null;
          }
        };

        const measureLineEndRect = (lineEl: HTMLElement): DOMRect | null => {
          const endRange = document.createRange();
          endRange.selectNodeContents(lineEl);
          endRange.collapse(false);
          const r = endRange.getBoundingClientRect();
          if (r.height > 0) return r;
          const lastEl = lineEl.lastElementChild as HTMLElement | null;
          if (lastEl) {
            const lr = lastEl.getBoundingClientRect();
            if (lr.height > 0) {
              return new DOMRect(lr.right, lr.top, 0, lr.height);
            }
          }
          return null;
        };

        const onMove = (ev: PointerEvent) => {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          if (!dragging) {
            if (Math.hypot(dx, dy) < (fromGrip ? 4 : 5)) return;
            dragging = true;
            suppressNextClickRef.current = true;
            document.body.style.cursor = 'grabbing';
            clearTrigHoverTimers();
            setTrigBar(null);
            setBlockGrip(null);
            dragVisualEl.classList.add('is-block-dragging');
          }
          ev.preventDefault();

          const vx = ev.clientX - prevClientX;
          prevClientX = ev.clientX;
          tiltDeg = Math.max(-3.6, Math.min(3.6, tiltDeg * 0.6 + vx * 0.2));

          const wrapRect = wrap.getBoundingClientRect();
          const ghostX = ev.clientX - wrapRect.left - grabOffsetX;
          const ghostY = ev.clientY - wrapRect.top - grabOffsetY;

          const allLines = Array.from(el.children).filter(
            (n): n is HTMLElement =>
              n.nodeType === Node.ELEMENT_NODE &&
              (inlineTodoSource ? true : n !== sourceLine),
          );

          let dropLine: { top: number; left: number; width: number } | null = null;
          let caret: { left: number; top: number; height: number } | null = null;
          let inlineSlot: { left: number; top: number; height: number } | null = null;
          let plan: LineDropPlan | null = null;

          clearPartedLine();

          if (allLines.length > 0) {
            let best: HTMLElement | null = null;
            let bestDist = Infinity;
            for (const cand of allLines) {
              const r = cand.getBoundingClientRect();
              if (ev.clientY >= r.top && ev.clientY <= r.bottom) {
                best = cand;
                bestDist = 0;
                break;
              }
              const d = Math.min(Math.abs(ev.clientY - r.top), Math.abs(ev.clientY - r.bottom));
              if (d < bestDist) {
                bestDist = d;
                best = cand;
              }
            }

            if (best) {
              const br = best.getBoundingClientRect();
              const relY = (ev.clientY - br.top) / Math.max(1, br.height);
              const isPlainTextLine =
                !best.classList.contains('hmn-rt-todo') &&
                !best.classList.contains('hmn-rt-bullet') &&
                !best.dataset.heading;
              const bestHasText = (best.textContent ?? '').replace(/\u200B/g, '').trim().length > 0;

              // 待办块拖到有文字的正文行上（中段 20%..80%）→ 直接在文字末尾显出虚线小勾选框预览，松手即接在文字后面！
              if (
                isTodoDrag &&
                isPlainTextLine &&
                bestHasText &&
                best !== sourceLine &&
                relY >= 0.2 &&
                relY <= 0.8
              ) {
                const endRect = measureLineEndRect(best);
                const slotLeft = endRect
                  ? Math.min(br.right - 22, endRect.left + 6)
                  : Math.min(br.right - 22, br.left + 32);
                const slotTop = endRect ? endRect.top : br.top;
                const slotH = endRect ? endRect.height : Math.max(18, br.height);
                inlineSlot = {
                  left: Math.round(slotLeft - wrapRect.left),
                  top: Math.round(slotTop - wrapRect.top),
                  height: Math.round(slotH),
                };
                plan = { kind: 'inline-append', targetLine: best };
              } else if (!isTodoDrag && isPlainTextLine && relY > 0.28 && relY < 0.72) {
                const r = caretRangeFromPointCompat(ev.clientX, ev.clientY);
                if (r && best.contains(r.startContainer)) {
                  const beforeProbe = document.createRange();
                  beforeProbe.selectNodeContents(best);
                  beforeProbe.setEnd(r.startContainer, r.startOffset);
                  const afterProbe = document.createRange();
                  afterProbe.selectNodeContents(best);
                  afterProbe.setStart(r.startContainer, r.startOffset);
                  const hasBefore = beforeProbe.toString().trim().length > 0;
                  const hasAfter = afterProbe.toString().trim().length > 0;
                  if (hasBefore && hasAfter) {
                    const cr = r.getBoundingClientRect();
                    if (cr.height > 0) {
                      caret = {
                        left: Math.round(cr.left - wrapRect.left),
                        top: Math.round(cr.top - wrapRect.top),
                        height: Math.round(cr.height),
                      };
                      plan = { kind: 'split', targetLine: best, range: r };
                    }
                  }
                }
              }

              if (!plan) {
                const placeBefore = relY < 0.5;
                plan = { kind: placeBefore ? 'before' : 'after', targetLine: best };
                best.classList.add(placeBefore ? 'is-drop-above' : 'is-drop-below');
                partedLine = best;
                dropLine = {
                  top: Math.round((placeBefore ? br.top : br.bottom) - wrapRect.top),
                  left: Math.round(br.left - wrapRect.left),
                  width: Math.round(br.width),
                };
              }
            }
          }

          lineDropPlanRef.current = plan;
          flushDragVis({
            active: true,
            kind: slipKind,
            todoDone,
            label: displayLabel,
            ghostX: Math.round(ghostX),
            ghostY: Math.round(ghostY),
            tiltDeg: Number(tiltDeg.toFixed(2)),
            caret,
            inlineSlot,
            dropLine,
          });

          if (tiltDecayTimer !== null) window.clearTimeout(tiltDecayTimer);
          tiltDecayTimer = window.setTimeout(() => {
            tiltDecayTimer = null;
            tiltDeg = -0.8;
            setDragVis((cur) => (cur.active ? { ...cur, tiltDeg: -0.8 } : cur));
          }, 85);
        };

        const finish = (cancelled: boolean) => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onCancel);
          if (tiltDecayTimer !== null) window.clearTimeout(tiltDecayTimer);
          if (dragVisRaf !== null) window.cancelAnimationFrame(dragVisRaf);
          pendingDragVis = null;
          clearPartedLine();
          document.body.style.cursor = '';
          dragVisualEl.classList.remove('is-block-dragging');
          setDragVis({
            active: false,
            kind: 'text',
            todoDone: false,
            label: '',
            ghostX: 0,
            ghostY: 0,
            tiltDeg: 0,
            caret: null,
            inlineSlot: null,
            dropLine: null,
          });

          if (!dragging) return;
          window.setTimeout(() => {
            suppressNextClickRef.current = false;
          }, 90);

          const plan = lineDropPlanRef.current;
          lineDropPlanRef.current = null;
          if (cancelled || !plan || !el.contains(plan.targetLine)) return;

          let landedEl: HTMLElement = sourceLine;

          if (plan.kind === 'inline-append' && isTodoDrag) {
            const done = dragVisualEl.dataset.todo === 'done';
            const bodyEl = inlineTodoSource
              ? inlineTodoSource.querySelector<HTMLElement>('.hmn-rt-inline-todo-body')
              : sourceLine.querySelector<HTMLElement>('.hmn-rt-todo-body');
            const bodyHtml = (bodyEl?.innerHTML ?? '').replace(/<br\s*\/?>/gi, '').trim();

            if (inlineTodoSource) {
              const prevSib = inlineTodoSource.previousSibling;
              inlineTodoSource.remove();
              if (prevSib?.nodeType === Node.TEXT_NODE && prevSib.textContent) {
                prevSib.textContent = prevSib.textContent.replace(/[ \t]+$/, '');
              }
            } else {
              sourceLine.remove();
            }

            for (const br of Array.from(plan.targetLine.querySelectorAll(':scope > br'))) {
              br.remove();
            }
            const lastChild = plan.targetLine.lastChild;
            if (
              !lastChild ||
              lastChild.nodeType !== Node.TEXT_NODE ||
              !/\s$/.test(lastChild.textContent ?? '')
            ) {
              plan.targetLine.appendChild(document.createTextNode(' '));
            }
            const chip = createInlineTodoEl(done, bodyHtml);
            plan.targetLine.appendChild(chip);
            landedEl = chip;
          } else if (inlineTodoSource && (plan.kind === 'before' || plan.kind === 'after')) {
            const done = inlineTodoSource.dataset.todo === 'done';
            const bodyEl = inlineTodoSource.querySelector<HTMLElement>('.hmn-rt-inline-todo-body');
            const bodyHtml = (bodyEl?.innerHTML ?? '').replace(/\u200B/g, '').trim();
            const prevSib = inlineTodoSource.previousSibling;
            inlineTodoSource.remove();
            if (prevSib?.nodeType === Node.TEXT_NODE && prevSib.textContent) {
              prevSib.textContent = prevSib.textContent.replace(/[ \t]+$/, '');
            }
            if ((sourceLine.textContent ?? '').replace(/\u200B/g, '').trim().length === 0) {
              sourceLine.innerHTML = '<br>';
            }
            const promoted = createTodoEl(done, bodyHtml);
            if (plan.kind === 'before') plan.targetLine.before(promoted);
            else plan.targetLine.after(promoted);
            landedEl = promoted;
          } else if (plan.kind === 'before') {
            plan.targetLine.before(sourceLine);
          } else if (plan.kind === 'after') {
            plan.targetLine.after(sourceLine);
          } else if (plan.kind === 'split') {
            const { targetLine, range } = plan;
            const tailRange = document.createRange();
            tailRange.setStart(range.startContainer, range.startOffset);
            tailRange.setEnd(targetLine, targetLine.childNodes.length);
            const frag = tailRange.extractContents();
            const tmp = document.createElement('div');
            tmp.appendChild(frag);
            const afterHtml = tmp.innerHTML.replace(/^(\s|&nbsp;)+/i, '');
            const afterLine = createLineEl(afterHtml);
            targetLine.after(sourceLine);
            sourceLine.after(afterLine);
          }

          landedEl.classList.remove('is-block-land');
          void landedEl.offsetWidth;
          landedEl.classList.add('is-block-land');
          window.setTimeout(() => landedEl.classList.remove('is-block-land'), 260);

          emitCurrent();
          window.requestAnimationFrame(() => {
            if (editorRef.current) {
              syncCanvasTextAvoidance(editorRef.current, canvasObstaclesRef.current);
              syncTodoScribbleOverlays(editorRef.current);
              decorateLivingTokens();
            }
          });
        };

        const onUp = () => finish(false);
        const onCancel = () => finish(true);
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
      },
      [caretRangeFromPointCompat, clearTrigHoverTimers, decorateLivingTokens, emitCurrent],
    );

    /** 按住拖拽时间块或待办勾选框/圆点进行块级移动（移动 > 6px 启动，与单击勾选/编辑/窗口拖拽零冲突）。 */
    const handleEditorPointerDown = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        const target = e.target as HTMLElement | null;
        const el = editorRef.current;
        const wrap = wrapRef.current;
        if (!el || !wrap) return;

        // 1) 待办复选框（含行内待办）或无序列表圆点按住拖动 >6px → 拖拽块（<6px 正常单击勾选）
        const cbOrDot = target?.closest<HTMLElement>('[data-cb="1"], [data-dot="1"]');
        if (cbOrDot) {
          const inlineTodoEl = cbOrDot.closest<HTMLElement>('.hmn-rt-inline-todo');
          const sourceLine = closestLineIn(el, cbOrDot);
          if (sourceLine) {
            e.stopPropagation();
            startBlockLineDrag(sourceLine, e.clientX, e.clientY, false, inlineTodoEl);
            return;
          }
        }

        // 点击待办行外框空白间隙时，直接把光标引导至待办正文区，杜绝光标压在复选框上
        if (target?.classList.contains('hmn-rt-todo') || target?.classList.contains('hmn-rt-bullet')) {
          const bodyEl = target.querySelector<HTMLElement>('.hmn-rt-todo-body, .hmn-rt-bullet-body');
          if (bodyEl) {
            e.preventDefault();
            el.focus();
            placeCaret(bodyEl, e.clientX > bodyEl.getBoundingClientRect().left + 8);
            return;
          }
        }

        // 2) 行内 `@时间/软件` 块拖拽
        const gripEl = target?.closest<HTMLElement>('[data-trig-grip="1"]');
        const cdEl = target?.closest<HTMLElement>('.hmn-rt-trig--cd');
        const sourceEl = gripEl
          ? gripEl.closest<HTMLElement>('.hmn-rt-trig')
          : cdEl;
        if (!sourceEl) return;

        // 阻止事件冒泡给外层便签卡片，绝不误触发整窗拖拽
        e.stopPropagation();

        const rawToken =
          sourceEl.dataset.trigRaw ??
          sourceEl.querySelector<HTMLElement>('.hmn-rt-trig__raw')?.textContent ??
          '';
        if (!rawToken) return;
        const displayLabel =
          sourceEl.querySelector<HTMLElement>('.hmn-rt-trig__digits')?.textContent?.trim() ||
          rawToken;

        const startX = e.clientX;
        const startY = e.clientY;
        const trigRect = sourceEl.getBoundingClientRect();
        const trigGrabX = Math.max(8, Math.min(Math.max(12, trigRect.width - 8), startX - trigRect.left));
        const trigGrabY = Math.max(6, Math.min(Math.max(10, trigRect.height - 6), startY - trigRect.top));
        let dragging = false;
        let prevClientX = startX;
        let tiltDeg = 0;
        let tiltDecayTimer: number | null = null;
        let trigVisRaf: number | null = null;
        let pendingTrigVis: BlockDragVisualState | null = null;
        dropRangeRef.current = null;

        const onMove = (ev: PointerEvent) => {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          if (!dragging) {
            if (Math.hypot(dx, dy) < 5) return;
            dragging = true;
            suppressNextClickRef.current = true;
            document.body.style.cursor = 'grabbing';
            clearTrigHoverTimers();
            setTrigBar(null);
            sourceEl.classList.add('is-drag-source');
          }
          ev.preventDefault();
          const vx = ev.clientX - prevClientX;
          prevClientX = ev.clientX;
          tiltDeg = Math.max(-3.6, Math.min(3.6, tiltDeg * 0.6 + vx * 0.2));

          const wrapRect = wrap.getBoundingClientRect();
          const ghostX = ev.clientX - wrapRect.left - trigGrabX;
          const ghostY = ev.clientY - wrapRect.top - trigGrabY;

          let caret: { left: number; top: number; height: number } | null = null;
          const r = caretRangeFromPointCompat(ev.clientX, ev.clientY);
          if (
            r &&
            el.contains(r.startContainer) &&
            !sourceEl.contains(r.startContainer) &&
            !(r.startContainer instanceof HTMLElement && r.startContainer.closest('.hmn-rt-trig'))
          ) {
            dropRangeRef.current = r;
            const cr = r.getBoundingClientRect();
            if (cr.height > 0) {
              caret = {
                left: Math.round(cr.left - wrapRect.left),
                top: Math.round(cr.top - wrapRect.top),
                height: Math.round(cr.height),
              };
            }
          } else {
            dropRangeRef.current = null;
          }

          pendingTrigVis = {
            active: true,
            kind: 'trigger',
            todoDone: false,
            label: displayLabel,
            ghostX: Math.round(ghostX),
            ghostY: Math.round(ghostY),
            tiltDeg: Number(tiltDeg.toFixed(2)),
            caret,
            inlineSlot: null,
            dropLine: null,
          };
          if (trigVisRaf === null) {
            trigVisRaf = window.requestAnimationFrame(() => {
              trigVisRaf = null;
              if (pendingTrigVis) {
                setDragVis(pendingTrigVis);
                pendingTrigVis = null;
              }
            });
          }

          if (tiltDecayTimer !== null) window.clearTimeout(tiltDecayTimer);
          tiltDecayTimer = window.setTimeout(() => {
            tiltDecayTimer = null;
            tiltDeg = -0.8;
            setDragVis((cur) => (cur.active ? { ...cur, tiltDeg: -0.8 } : cur));
          }, 85);
        };

        const finish = (cancelled: boolean) => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onCancel);
          if (tiltDecayTimer !== null) window.clearTimeout(tiltDecayTimer);
          if (trigVisRaf !== null) window.cancelAnimationFrame(trigVisRaf);
          pendingTrigVis = null;
          document.body.style.cursor = '';
          sourceEl.classList.remove('is-drag-source');
          setDragVis({
            active: false,
            kind: 'text',
            todoDone: false,
            label: '',
            ghostX: 0,
            ghostY: 0,
            tiltDeg: 0,
            caret: null,
            inlineSlot: null,
            dropLine: null,
          });

          if (!dragging) return;
          window.setTimeout(() => {
            suppressNextClickRef.current = false;
          }, 80);

          const targetRange = dropRangeRef.current;
          dropRangeRef.current = null;
          if (cancelled || !targetRange || !el.contains(targetRange.startContainer)) return;

          // 先在落点插入锚点，再移除源块，防止 DOM 变动破坏 targetRange
          const marker = document.createElement('span');
          marker.dataset.dropMarker = '1';
          try {
            targetRange.insertNode(marker);
          } catch {
            return;
          }

          // 移除源块并顺手清理多余双空格
          const prevSib = sourceEl.previousSibling;
          const nextSib = sourceEl.nextSibling;
          const oldLine = closestLineIn(el, sourceEl);
          sourceEl.remove();
          if (
            prevSib?.nodeType === Node.TEXT_NODE &&
            nextSib?.nodeType === Node.TEXT_NODE &&
            prevSib.textContent?.endsWith(' ') &&
            nextSib.textContent?.startsWith(' ')
          ) {
            nextSib.textContent = nextSib.textContent.slice(1);
          }
          if (oldLine && !oldLine.textContent?.length && !oldLine.querySelector('br')) {
            const inner =
              oldLine.querySelector<HTMLElement>('.hmn-rt-todo-body, .hmn-rt-bullet-body') ??
              oldLine;
            if (!inner.textContent?.length && !inner.querySelector('br')) {
              inner.innerHTML = '<br>';
            }
          }

          // 在落点以手写落墨动画放下该时间块，并在左右智能补空格保持纸面呼吸感
          const frag = document.createDocumentFragment();
          const mPrev = marker.previousSibling;
          const mNext = marker.nextSibling;
          if (
            mPrev?.nodeType === Node.TEXT_NODE &&
            mPrev.textContent &&
            !/\s$/.test(mPrev.textContent)
          ) {
            frag.appendChild(document.createTextNode(' '));
          }
          const fresh = document.createElement('span');
          fresh.className = 'hmn-rt-ink-fresh';
          fresh.dataset.inkFresh = '1';
          fresh.textContent = rawToken;
          frag.appendChild(fresh);
          if (
            mNext?.nodeType === Node.TEXT_NODE &&
            mNext.textContent &&
            !/^\s/.test(mNext.textContent)
          ) {
            frag.appendChild(document.createTextNode(' '));
          }
          const targetLine = closestLineIn(el, marker);
          marker.replaceWith(frag);
          // 落到原本只有 `<br>` 的纯空行时，清理多余的 `<br>` 避免产生看不见的占位空行
          if (targetLine) {
            const targetInner =
              targetLine.querySelector<HTMLElement>('.hmn-rt-todo-body, .hmn-rt-bullet-body') ??
              targetLine;
            if ((targetInner.textContent ?? '').trim().length > 0) {
              for (const br of Array.from(targetInner.querySelectorAll('br'))) {
                br.remove();
              }
            }
          }

          emitCurrent();
          if (inkMorphTimerRef.current !== null) window.clearTimeout(inkMorphTimerRef.current);
          inkMorphTimerRef.current = window.setTimeout(() => {
            inkMorphTimerRef.current = null;
            if (fresh.isConnected) {
              fresh.replaceWith(document.createTextNode(fresh.textContent ?? rawToken));
            }
            decorateLivingTokens();
          }, 420);
        };

        const onUp = () => finish(false);
        const onCancel = () => finish(true);
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
      },
      [
        caretRangeFromPointCompat,
        clearTrigHoverTimers,
        decorateLivingTokens,
        emitCurrent,
        startBlockLineDrag,
      ],
    );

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

      const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        if (barVisibleRef.current) {
          barVisibleRef.current = false;
          setBar((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        }
        return;
      }
      // 选区格式工具栏通过 fixed Portal 始终优先浮于选中文字正上方（即使在第 1 行也绝不遮挡下方正文）
      const barHalfW = 122;
      const barH = 34;
      const gap = 10;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const rawLeft = rect.left + rect.width / 2;
      const left = Math.max(barHalfW + 8, Math.min(vw - barHalfW - 8, rawLeft));
      const below = rect.top < barH + gap + 6;
      const top = below
        ? Math.min(vh - barH - 6, rect.bottom + gap)
        : Math.max(6, rect.top - barH - gap);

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
      let selRaf: number | null = null;
      const onSelChange = () => {
        if (selRaf !== null) return;
        selRaf = window.requestAnimationFrame(() => {
          selRaf = null;
          const el = editorRef.current;
          if (el && (document.activeElement === el || el.contains(document.activeElement))) {
            normalizeCaretInLine(el);
          }
          refreshSelectionBar();
        });
      };
      document.addEventListener('selectionchange', onSelChange);
      return () => {
        if (selRaf !== null) window.cancelAnimationFrame(selRaf);
        document.removeEventListener('selectionchange', onSelChange);
      };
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
    useRecedeBackdrop(linkModal.open);

    useEffect(() => {
      const dlg = linkDialogRef.current;
      if (!dlg) return;
      if (linkModal.open) {
        dlg.removeAttribute('data-closing');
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
        void closeTopLayerDialog(dlg);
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
          `<a class="hmn-rt-link" href="${escapeAttr(safeUrl)}" data-href="${escapeAttr(safeUrl)}" data-tip="${escapeAttr(safeUrl)}">${escapeHtml(linkModal.selectedText || safeUrl)}</a>`,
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
        scrollToTrigger: (triggerId: string) => {
          const el = editorRef.current;
          if (!el) return;
          const target = el.querySelector<HTMLElement>(`.hmn-rt-trig[data-trig-id="${CSS.escape(triggerId)}"]`);
          target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        },
      }),
      [insertTodo, openLinkDialog, setBlockType, toggleBullet, toggleFormat],
    );

    const handleClick = useCallback(
      (e: React.MouseEvent<HTMLDivElement>) => {
        const target = e.target as HTMLElement | null;
        const cb = target?.closest<HTMLElement>('[data-cb="1"]');
        if (cb) {
          if (suppressNextClickRef.current) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          const row = cb.closest<HTMLElement>('.hmn-rt-todo, .hmn-rt-inline-todo');
          if (!row) return;
          const nextDone = row.dataset.todo !== 'done';
          row.dataset.todo = nextDone ? 'done' : 'open';
          cb.setAttribute('aria-checked', nextDone ? 'true' : 'false');
          if (editorRef.current) {
            syncTodoScribbleOverlays(editorRef.current, nextDone ? row : null);
          }
          emitCurrent();
          window.requestAnimationFrame(decorateLivingTokens);
          return;
        }
        const cdSpan = target?.closest<HTMLElement>('.hmn-rt-trig--cd');
        if (cdSpan) {
          if (suppressNextClickRef.current) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          const id = cdSpan.dataset.trigId;
          if (e.detail >= 2) {
            const key = cdSpan.dataset.trigKey ?? '';
            if (key) editTriggerInPlace(key);
            return;
          }
          if (id && onTriggerActionRef.current) {
            const isPaused = cdSpan.classList.contains('is-paused');
            const isDone = cdSpan.classList.contains('is-done');
            const isFired = cdSpan.classList.contains('is-fired');
            if (!isDone && !isFired) {
              onTriggerActionRef.current(id, isPaused ? 'resume' : 'pause');
            }
          }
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
        window.requestAnimationFrame(() => {
          refreshGhostAtCaret();
          decorateLivingTokens();
        });
      },
      [decorateLivingTokens, editTriggerInPlace, emitCurrent, refreshGhostAtCaret],
    );

    const getFilteredSlashCommands = useCallback(
      (query: string): SlashCommandDef[] => {
        const q = query.trim().toLowerCase();
        if (!q) return SLASH_COMMANDS;
        return SLASH_COMMANDS.filter((cmd) => {
          if (cmd.keywords.some((kw) => kw.toLowerCase().includes(q))) return true;
          const label = t(cmd.labelKey).toLowerCase();
          const desc = t(cmd.descKey).toLowerCase();
          return label.includes(q) || desc.includes(q);
        });
      },
      [t],
    );

    const refreshSlashAtCaret = useCallback(() => {
      if (!enableSlashMenuRef.current) return;
      const el = editorRef.current;
      if (!el || composingRef.current) {
        setSlash((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || !sel.isCollapsed || !el.contains(sel.anchorNode)) {
        setSlash((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      const range = sel.getRangeAt(0);
      const node = range.startContainer;
      if (node.nodeType !== Node.TEXT_NODE) {
        setSlash((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      const textBefore = (node.textContent ?? '').slice(0, range.startOffset).replace(/\u00A0/g, ' ');
      const m = textBefore.match(SLASH_CMD_RE);
      if (!m) {
        slashDismissedTokenRef.current = null;
        setSlash((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      const rawToken = m[1]!;
      const query = m[2] ?? '';
      if (slashDismissedTokenRef.current === rawToken) return;
      slashDismissedTokenRef.current = null;

      const rect = range.getBoundingClientRect();
      if (rect.height === 0 && rect.width === 0) {
        setSlash((prev) => (prev.visible ? { ...prev, visible: false } : prev));
        return;
      }
      const menuW = 248;
      const menuH = 296;
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - menuW - 12));
      const spaceBelow = window.innerHeight - rect.bottom;
      const above = spaceBelow < Math.min(menuH, 230) && rect.top > 200;
      const top = above ? Math.max(12, rect.top - 6) : Math.min(window.innerHeight - 12, rect.bottom + 6);

      setSlash((prev) => {
        const sameQuery = prev.visible && prev.query === query;
        const count = getFilteredSlashCommands(query).length;
        return {
          visible: true,
          left: Math.round(left),
          top: Math.round(top),
          above,
          query,
          rawToken,
          index: sameQuery ? Math.min(prev.index, Math.max(0, count - 1)) : 0,
        };
      });
    }, [getFilteredSlashCommands]);

    const removeCurrentSlashToken = useCallback((): boolean => {
      const s = slashRef.current;
      const el = editorRef.current;
      if (!s.visible || !el) return false;
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || !sel.isCollapsed || !el.contains(sel.anchorNode)) {
        return false;
      }
      const range = sel.getRangeAt(0);
      const node = range.startContainer;
      if (node.nodeType !== Node.TEXT_NODE) return false;
      const textNode = node as Text;
      const offset = range.startOffset;
      const before = textNode.data.slice(0, offset);
      const startIdx = before.length - s.rawToken.length;
      if (startIdx < 0) return false;
      textNode.deleteData(startIdx, s.rawToken.length);
      const nextRange = document.createRange();
      nextRange.setStart(textNode, startIdx);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
      return true;
    }, []);

    const executeSlashCommand = useCallback(
      (cmdId: SlashCommandId) => {
        const el = editorRef.current;
        if (!el) return;
        removeCurrentSlashToken();
        setSlash((prev) => ({ ...prev, visible: false }));

        if (cmdId === 'todo') {
          insertTodo();
          return;
        }
        if (cmdId === 'h1' || cmdId === 'h2' || cmdId === 'h3') {
          setBlockType(cmdId);
          return;
        }
        if (cmdId === 'bullet') {
          toggleBullet();
          return;
        }
        if (cmdId === 'link') {
          openLinkDialog();
          return;
        }
        if (cmdId === 'image' || cmdId === 'voice') {
          emitCurrent();
          onSlashActionRef.current?.(cmdId);
          return;
        }
        if (cmdId === 'reminder') {
          const sel = window.getSelection();
          if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
            const range = sel.getRangeAt(0);
            const atNode = document.createTextNode('@');
            range.insertNode(atNode);
            const nextRange = document.createRange();
            nextRange.setStart(atNode, 1);
            nextRange.collapse(true);
            sel.removeAllRanges();
            sel.addRange(nextRange);
          }
          emitCurrent();
          window.requestAnimationFrame(() => refreshGhostAtCaret());
          return;
        }
        if (cmdId === 'pomodoro') {
          const sel = window.getSelection();
          if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
            const range = sel.getRangeAt(0);
            const tokenNode = document.createTextNode('@番茄 25min ');
            range.insertNode(tokenNode);
            const nextRange = document.createRange();
            nextRange.setStart(tokenNode, tokenNode.length);
            nextRange.collapse(true);
            sel.removeAllRanges();
            sel.addRange(nextRange);
          }
          emitCurrent();
          window.requestAnimationFrame(() => decorateLivingTokens());
          return;
        }
        if (cmdId === 'divider') {
          const sel = window.getSelection();
          const line = sel?.anchorNode ? closestLineIn(el, sel.anchorNode) : null;
          const divLine = document.createElement('div');
          divLine.className = 'hmn-rt-line';
          divLine.textContent = '──────────';
          const nextLine = createLineEl('');
          if (line && line.parentNode === el) {
            if ((line.textContent ?? '').trim() === '') {
              line.replaceWith(divLine);
              divLine.after(nextLine);
            } else {
              line.after(divLine);
              divLine.after(nextLine);
            }
          } else {
            el.appendChild(divLine);
            el.appendChild(nextLine);
          }
          placeCaret(nextLine, false);
          emitCurrent();
        }
      },
      [
        decorateLivingTokens,
        emitCurrent,
        insertTodo,
        openLinkDialog,
        refreshGhostAtCaret,
        removeCurrentSlashToken,
        setBlockType,
        toggleBullet,
      ],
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
      window.requestAnimationFrame(() => {
        if (editorRef.current) {
          syncCanvasTextAvoidance(editorRef.current, canvasObstaclesRef.current);
          syncTodoScribbleOverlays(editorRef.current);
        }
        refreshSelectionBar();
        refreshGhostAtCaret();
        refreshSlashAtCaret();
      });
    }, [emitCurrent, refreshGhostAtCaret, refreshSelectionBar, refreshSlashAtCaret]);

    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.nativeEvent.isComposing || composingRef.current) return;

        // ── 行内 `/` 命令块菜单键盘契约：↑↓ 选择、Enter/Tab 确认、Esc 关闭 ──
        if (slashRef.current.visible) {
          const filtered = getFilteredSlashCommands(slashRef.current.query);
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            if (filtered.length > 0) {
              e.preventDefault();
              e.stopPropagation();
              const dir = e.key === 'ArrowUp' ? -1 : 1;
              setSlash((prev) => ({
                ...prev,
                index: (prev.index + dir + filtered.length) % filtered.length,
              }));
              return;
            }
          }
          if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
            const picked = filtered[slashRef.current.index] ?? filtered[0];
            if (picked) {
              e.preventDefault();
              e.stopPropagation();
              executeSlashCommand(picked.id);
              return;
            }
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            slashDismissedTokenRef.current = slashRef.current.rawToken;
            setSlash((prev) => ({ ...prev, visible: false }));
            return;
          }
        }

        // ── 行内 `@` 幽灵联想键盘契约：Tab / ↑↓ 循环候选、Enter 落墨确定、Esc 隐去 ──
        if (ghostRef.current.visible) {
          if (e.key === 'Tab') {
            e.preventDefault();
            e.stopPropagation();
            const len = ghostRef.current.suggestions.length;
            if (len > 1) {
              const dir = e.shiftKey ? -1 : 1;
              setGhost((prev) => ({
                ...prev,
                index: (prev.index + dir + len) % len,
                swapGen: prev.swapGen + 1,
              }));
            }
            return;
          }
          if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && ghostRef.current.suggestions.length > 1) {
            e.preventDefault();
            e.stopPropagation();
            const len = ghostRef.current.suggestions.length;
            const dir = e.key === 'ArrowUp' ? -1 : 1;
            setGhost((prev) => ({
              ...prev,
              index: (prev.index + dir + len) % len,
              swapGen: prev.swapGen + 1,
            }));
            return;
          }
          if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            e.stopPropagation();
            commitGhostSuggestion();
            return;
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            ghostDismissedTokenRef.current = ghostRef.current.typedWithAt;
            setGhost((prev) => ({ ...prev, visible: false }));
            return;
          }
        }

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

        // 待办 / 无序列表行内按 Enter：空行原地退回普通空行，非空行在正下方续下一条且光标稳落新行起点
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
          const plainText = (bodyEl.textContent ?? '').replace(/\u200B/g, '').trim();
          if (!plainText) {
            const plainLine = createLineEl();
            line.replaceWith(plainLine);
            placeCaret(plainLine, false);
            emitCurrent();
            window.requestAnimationFrame(refreshSelectionBar);
            return;
          }
          if (!range.collapsed) range.deleteContents();
          let tailHtml = '';
          if (bodyEl.contains(range.startContainer)) {
            const tailRange = document.createRange();
            tailRange.setStart(range.startContainer, range.startOffset);
            tailRange.setEnd(bodyEl, bodyEl.childNodes.length);
            const frag = tailRange.extractContents();
            const tmp = document.createElement('div');
            tmp.appendChild(frag);
            const rawTail = tmp.innerHTML;
            if (rawTail !== '<br>') tailHtml = rawTail;
          }
          if (!bodyEl.textContent?.length && !bodyEl.querySelector('br')) {
            bodyEl.innerHTML = '<br>';
          }
          const nextRow = isTodo ? createTodoEl(false, tailHtml) : createBulletEl(tailHtml);
          line.after(nextRow);
          const nextBody = nextRow.querySelector<HTMLElement>(bodySel)!;
          placeCaret(nextBody, false);
          nextRow.scrollIntoView({ block: 'nearest' });
          emitCurrent();
          window.requestAnimationFrame(refreshSelectionBar);
          return;
        }

        // 行内待办正文开头按 Backspace → 轻柔解包回普通文字
        if (e.key === 'Backspace') {
          const inlineTodo =
            range.startContainer instanceof HTMLElement
              ? range.startContainer.closest<HTMLElement>('.hmn-rt-inline-todo')
              : range.startContainer.parentElement?.closest<HTMLElement>('.hmn-rt-inline-todo');
          const inlineBody = inlineTodo?.querySelector<HTMLElement>('.hmn-rt-inline-todo-body');
          if (inlineTodo && inlineBody && isCaretAtStartOf(inlineBody, range)) {
            e.preventDefault();
            const txt = (inlineBody.textContent ?? '').replace(/\u200B/g, '');
            const textNode = document.createTextNode(txt);
            inlineTodo.replaceWith(textNode);
            const r = document.createRange();
            r.setStart(textNode, 0);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);
            emitCurrent();
            window.requestAnimationFrame(refreshSelectionBar);
            return;
          }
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
      [
        commitGhostSuggestion,
        emitCurrent,
        executeSlashCommand,
        getFilteredSlashCommands,
        openLinkDialog,
        refreshSelectionBar,
        toggleFormat,
      ],
    );

    const handlePaste = useCallback(
      (e: React.ClipboardEvent<HTMLDivElement>) => {
        const items = Array.from(e.clipboardData.items ?? []);
        const imageFiles: File[] = [];
        for (const item of items) {
          if (item.kind === 'file' && item.type.startsWith('image/')) {
            const f = item.getAsFile();
            if (f) imageFiles.push(f);
          }
        }
        if (imageFiles.length > 0 && onPasteImagesRef.current) {
          e.preventDefault();
          onPasteImagesRef.current(imageFiles);
          return;
        }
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
      <div
        ref={wrapRef}
        className={`hmn-rt-wrap${className ? ` ${className}` : ''}`}
        onMouseLeave={() => {
          hoveredLineElRef.current = null;
          setBlockGrip(null);
        }}
      >
        {/* 选区悬浮深色气泡：通过 fixed Portal 始终优先浮在选中文字正上方，绝不遮挡正文 */}
        {typeof document !== 'undefined' &&
          createPortal(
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
                    data-tip={h.toUpperCase()}
                    data-tip-side="top"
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
                  data-tip={`${t('notes.formatBold')} (${modKey}B)`}
                  data-tip-side="top"
                  onClick={() => toggleFormat('bold')}
                >
                  B
                </button>
                <button
                  type="button"
                  className="hmn-rt-bar__btn hmn-rt-bar__btn--i"
                  aria-label={t('notes.formatItalic')}
                  aria-pressed={bar.italic}
                  data-tip={`${t('notes.formatItalic')} (${modKey}I)`}
                  data-tip-side="top"
                  onClick={() => toggleFormat('italic')}
                >
                  I
                </button>
                <button
                  type="button"
                  className="hmn-rt-bar__btn hmn-rt-bar__btn--u"
                  aria-label={t('notes.formatUnderline')}
                  aria-pressed={bar.underline}
                  data-tip={`${t('notes.formatUnderline')} (${modKey}U)`}
                  data-tip-side="top"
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
                data-tip={`${t('notes.addLink')} (${modKey}K)`}
                data-tip-side="top"
                onClick={openLinkDialog}
              >
                <Link2 size={13.5} strokeWidth={2.1} aria-hidden="true" />
              </button>
            </div>,
            document.body,
          )}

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
          onPointerDown={handleEditorPointerDown}
          onMouseOver={(e) => {
            if (dragVis.active) return;
            const target = e.target as HTMLElement | null;
            const el = editorRef.current;
            const wrap = wrapRef.current;
            if (el && wrap && target) {
              const line = closestLineIn(el, target);
              if (line && line !== hoveredLineElRef.current) {
                const hasContent =
                  line.classList.contains('hmn-rt-todo') ||
                  line.classList.contains('hmn-rt-bullet') ||
                  (line.textContent ?? '').trim().length > 0;
                if (hasContent && el.children.length > 1) {
                  hoveredLineElRef.current = line;
                  setBlockGrip({
                    top: Math.round(el.offsetTop + line.offsetTop - el.scrollTop),
                    height: Math.round(line.offsetHeight),
                    isTodo: line.classList.contains('hmn-rt-todo'),
                  });
                } else {
                  hoveredLineElRef.current = null;
                  setBlockGrip(null);
                }
              }
            }
            const trigEl = target?.closest<HTMLElement>('.hmn-rt-trig');
            if (trigEl) {
              if (hoveredTrigElRef.current === trigEl) {
                if (trigHoverOutTimerRef.current !== null) {
                  window.clearTimeout(trigHoverOutTimerRef.current);
                  trigHoverOutTimerRef.current = null;
                }
                return;
              }
              clearTrigHoverTimers();
              trigHoverInTimerRef.current = window.setTimeout(() => {
                trigHoverInTimerRef.current = null;
                if (trigEl.isConnected) openTrigHoverBar(trigEl);
              }, 130);
            }
          }}
          onMouseOut={(e) => {
            const trigEl = (e.target as HTMLElement | null)?.closest<HTMLElement>('.hmn-rt-trig');
            const related = e.relatedTarget as HTMLElement | null;
            if (trigEl && (!related || !trigEl.contains(related))) {
              scheduleCloseTrigHoverBar();
            }
          }}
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
            if (ghostRef.current.visible) refreshGhostAtCaret();
            if (slashRef.current.visible) refreshSlashAtCaret();
          }}
          onBlur={() => {
            barVisibleRef.current = false;
            editingRawKeyRef.current = null;
            setBar((prev) => (prev.visible ? { ...prev, visible: false } : prev));
            setGhost((prev) => (prev.visible ? { ...prev, visible: false } : prev));
            setSlash((prev) => (prev.visible ? { ...prev, visible: false } : prev));
            window.requestAnimationFrame(decorateLivingTokens);
            onBlur?.();
          }}
        />

        {/* 行内 `@` 幽灵联想：行尾原位贴合基线；后方有文字时自动浮起为纸面轻提示，绝不遮挡文字 */}
        {ghost.visible && ghost.suggestions[ghost.index] && (
          <span
            key={ghost.swapGen}
            className={`hmn-rt-ghost${ghost.floating ? ' is-floating' : ''}${ghost.above ? ' is-above' : ''}`}
            aria-hidden="true"
            style={{
              left: ghost.left,
              top: ghost.top,
              fontFamily,
              fontSize: ghost.floating ? Math.max(12, fontSize - 2) : fontSize,
              fontWeight,
            }}
          >
            {ghost.floating ? (
              <span className="hmn-rt-ghost__replace">
                {ghost.suggestions[ghost.index]!.fullToken}
              </span>
            ) : ghost.suggestions[ghost.index]!.replaceWholeFragment ? (
              <span className="hmn-rt-ghost__replace">
                {' '}
                → {ghost.suggestions[ghost.index]!.fullToken}
              </span>
            ) : (
              <span className="hmn-rt-ghost__suffix">
                {ghost.suggestions[ghost.index]!.ghostSuffix}
              </span>
            )}
            <span className="hmn-rt-ghost__hint">
              · {ghost.suggestions[ghost.index]!.hint}
            </span>
            {ghost.suggestions.length > 1 && (
              <span className="hmn-rt-ghost__key">Tab</span>
            )}
          </span>
        )}

        {/* 精简纸面悬停微操作条（仅保留紧凑动作按钮，按左右边界自适应贴边绝不裁切） */}
        {trigBar && trigBar.visible && !dragVis.active && (
          <div
            className={`hmn-rt-trig-bar hmn-rt-trig-bar--${trigBar.align}${trigBar.below ? ' is-below' : ''}`}
            style={{ left: trigBar.left, top: trigBar.top }}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={clearTrigHoverTimers}
            onMouseLeave={scheduleCloseTrigHoverBar}
          >
            {(trigBar.trigger.kind === 'countdown' || trigBar.trigger.kind === 'pomodoro') &&
              trigBar.trigger.status !== 'done' &&
              trigBar.trigger.status !== 'fired' && (
                <button
                  type="button"
                  className="hmn-rt-trig-bar__btn"
                  onClick={() => {
                    onTriggerActionRef.current?.(
                      trigBar.trigger.id,
                      trigBar.trigger.paused ? 'resume' : 'pause',
                    );
                    setTrigBar(null);
                  }}
                >
                  {trigBar.trigger.paused ? '继续' : '暂停'}
                </button>
              )}
            {!trigBar.isTodoLine ? (
              <button
                type="button"
                className="hmn-rt-trig-bar__btn is-accent"
                onClick={() => convertTriggerLineToTodo(trigBar.tokenKey)}
              >
                转为待办
              </button>
            ) : trigBar.trigger.status !== 'done' ? (
              <button
                type="button"
                className="hmn-rt-trig-bar__btn is-accent"
                onClick={() => completeTriggerInEditor(trigBar.tokenKey, trigBar.trigger.id)}
              >
                完成
              </button>
            ) : null}
            <button
              type="button"
              className="hmn-rt-trig-bar__btn"
              onClick={() => editTriggerInPlace(trigBar.tokenKey)}
            >
              编辑
            </button>
          </div>
        )}

        {/* 块级移动抓手（悬停任意待办/列表/正文块时浮现于左侧边距，不污染 contenteditable 内部 DOM） */}
        {blockGrip && !dragVis.active && (
          <button
            type="button"
            className="hmn-rt-block-grip"
            aria-label="拖动调整顺序"
            data-tip="拖动排序"
            style={{ top: blockGrip.top + Math.min(4, Math.max(0, (blockGrip.height - 20) / 2)) }}
            onPointerDown={(e) => {
              if (e.button !== 0 || !hoveredLineElRef.current) return;
              e.preventDefault();
              e.stopPropagation();
              startBlockLineDrag(hoveredLineElRef.current, e.clientX, e.clientY, true);
            }}
          >
            <GripVertical size={12} strokeWidth={2} aria-hidden="true" />
          </button>
        )}

        {/* 按住拖拽时间块或待办/正文块时的纸面裁剪纸条、手绘行间插槽、行尾虚线勾选槽与拆分光标 */}
        {dragVis.active && (
          <>
            <span
              className={`hmn-rt-drag-ghost${dragVis.todoDone ? ' is-done' : ''}`}
              aria-hidden="true"
              style={
                {
                  left: dragVis.ghostX,
                  top: dragVis.ghostY,
                  fontFamily,
                  fontSize,
                  fontWeight,
                  '--drag-tilt': `${dragVis.tiltDeg}deg`,
                } as React.CSSProperties
              }
            >
              {dragVis.kind === 'todo' && (
                <span
                  className={`hmn-rt-cb hmn-rt-cb--ghost${dragVis.todoDone ? ' is-done' : ''}`}
                />
              )}
              {dragVis.kind === 'bullet' && <span className="hmn-rt-drag-ghost__dot">•</span>}
              <span className="hmn-rt-drag-ghost__text">{dragVis.label}</span>
            </span>
            {dragVis.dropLine && (
              <span
                className="hmn-rt-drop-line"
                aria-hidden="true"
                style={{
                  left: dragVis.dropLine.left,
                  top: dragVis.dropLine.top,
                  width: dragVis.dropLine.width,
                }}
              />
            )}
            {dragVis.inlineSlot && (
              <span
                className="hmn-rt-inline-drop-slot"
                aria-hidden="true"
                style={{
                  left: dragVis.inlineSlot.left,
                  top: dragVis.inlineSlot.top,
                  height: dragVis.inlineSlot.height,
                }}
              >
                <span className="hmn-rt-inline-drop-slot__cb" />
                <span className="hmn-rt-inline-drop-slot__bar" />
              </span>
            )}
            {dragVis.caret && (
              <span
                className="hmn-rt-drop-caret"
                aria-hidden="true"
                style={{
                  left: dragVis.caret.left,
                  top: dragVis.caret.top,
                  height: dragVis.caret.height,
                }}
              />
            )}
          </>
        )}

        {/* 行内 `/` 命令块浮层菜单（macOS 磨砂弹性入场，键盘 ↑↓/Enter/Esc 全支持） */}
        {enableSlashMenu &&
          slash.visible &&
          createPortal(
            (() => {
              const filtered = getFilteredSlashCommands(slash.query);
              return (
                <div
                  ref={slashMenuRef}
                  className={`hmn-slash-menu${slash.above ? ' is-above' : ''}`}
                  role="listbox"
                  style={{ left: slash.left, top: slash.top }}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                >
                  {filtered.length === 0 ? (
                    <div className="hmn-slash-menu__empty">{t('notes.slash.empty')}</div>
                  ) : (
                    filtered.map((cmd, idx) => {
                      const Icon = cmd.icon;
                      const active = idx === slash.index;
                      return (
                        <button
                          key={cmd.id}
                          type="button"
                          role="option"
                          aria-selected={active}
                          className={`hmn-slash-menu__item${active ? ' is-active' : ''}`}
                          onMouseEnter={() => setSlash((prev) => ({ ...prev, index: idx }))}
                          onClick={() => executeSlashCommand(cmd.id)}
                        >
                          <span className="hmn-slash-menu__icon">
                            <Icon size={14} strokeWidth={1.8} />
                          </span>
                          <span className="hmn-slash-menu__meta">
                            <span className="hmn-slash-menu__label">{t(cmd.labelKey)}</span>
                            <span className="hmn-slash-menu__desc">{t(cmd.descKey)}</span>
                          </span>
                          {cmd.shortcut && (
                            <span className="hmn-slash-menu__key">{cmd.shortcut}</span>
                          )}
                        </button>
                      );
                    })
                  )}
                </div>
              );
            })(),
            document.body,
          )}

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
