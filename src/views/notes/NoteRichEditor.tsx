// Hold My Notes 风格富文本 + Markdown 实时编辑器：
// - 实时支持标题（# / ## / ###）、无序列表（- / *）、可勾选圆角方框待办（- [ ] / - [x]）、可点击链接（[文本](URL)）
// - 选区悬浮深色气泡：H1 / H2 / H3 | B / I / U | 🔗（点击或 Ctrl/Cmd+K 弹出 macOS 风格原生 <dialog> 链接框）
// - 双向无损序列化为标准 Markdown（完美对接 Obsidian 文件夹实时同步与云同步），兼容中文/日文 IME 组合输入

import './notes-rich-editor.css';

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

import { system } from '@/lib/ipc/system';
import { closeTopLayerDialog, useRecedeBackdrop } from '@/lib/motion';
import type { KnownAppEntry, NoteTrigger } from '@/lib/types';

import { syncCanvasTextAvoidance, type CanvasObstacleBox } from './noteCanvasAvoidance';
import { syncTodoScribbleOverlays } from './noteSketchStrike';
import { findInlineTriggerSpans, getGhostSuggestions } from './noteTriggers';
import {
  blockTypeOf,
  BULLET_TRIGGER_RE,
  closestAnchorIn,
  closestLineIn,
  createBulletEl,
  createHeadingEl,
  createLineEl,
  createTodoEl,
  DEFAULT_FMT,
  editorDomToMarkdown,
  escapeAttr,
  escapeHtml,
  GHOST_AT_RE,
  HEADING_TRIGGER_RE,
  isCaretAtStartOf,
  lineInnerHtml,
  markdownToEditorHtml,
  normalizeCaretInLine,
  placeCaret,
  sanitizeHref,
  TODO_TRIGGER_RE,
  updateLiveTriggerElement,
  type FloatingBarState,
  type GhostState,
  type LinkModalDraft,
  type RichBlockType,
  type RichFormatCommand,
  type RichFormatState,
  type SlashCommandId,
  type SlashState,
  type TriggerHoverBarState,
} from './richEditorCodec';
import {
  BlockDragOverlays,
  FloatingFormatBar,
  GhostSuggestionOverlay,
  LinkInsertDialog,
  SLASH_CMD_RE,
  SLASH_COMMANDS,
  SlashCommandMenu,
  TriggerHoverBar,
  type SlashCommandDef,
} from './richEditorOverlays';
import { useRichEditorDrag } from './useRichEditorDrag';

export {
  editorDomToMarkdown,
  markdownToEditorHtml,
  type RichBlockType,
  type RichFormatCommand,
  type RichFormatState,
};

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
    const scribbleSettleTimerRef = useRef<number | null>(null);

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

    const {
      dragVis,
      blockGrip,
      setBlockGrip,
      hoveredLineElRef,
      startBlockLineDrag,
      handleEditorPointerDown,
    } = useRichEditorDrag({
      editorRef,
      wrapRef,
      canvasObstaclesRef,
      suppressNextClickRef,
      inkMorphTimerRef,
      clearTrigHoverTimers,
      setTrigBar,
      decorateLivingTokens,
      emitCurrent,
    });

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
        <FloatingFormatBar
          toolbarRef={toolbarRef}
          bar={bar}
          modKey={modKey}
          onSetBlockType={setBlockType}
          onToggleFormat={toggleFormat}
          onOpenLinkDialog={openLinkDialog}
        />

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

        <GhostSuggestionOverlay
          ghost={ghost}
          fontFamily={fontFamily}
          fontSize={fontSize}
          fontWeight={fontWeight}
        />

        {trigBar && trigBar.visible && !dragVis.active && (
          <TriggerHoverBar
            trigBar={trigBar}
            onClearTimers={clearTrigHoverTimers}
            onScheduleClose={scheduleCloseTrigHoverBar}
            onTogglePause={(id, paused) => {
              onTriggerActionRef.current?.(id, paused ? 'resume' : 'pause');
              setTrigBar(null);
            }}
            onConvertToTodo={convertTriggerLineToTodo}
            onComplete={completeTriggerInEditor}
            onEditInPlace={editTriggerInPlace}
          />
        )}

        <BlockDragOverlays
          blockGrip={blockGrip}
          dragVis={dragVis}
          fontFamily={fontFamily}
          fontSize={fontSize}
          fontWeight={fontWeight}
          onGripPointerDown={(e) => {
            if (e.button !== 0 || !hoveredLineElRef.current) return;
            e.preventDefault();
            e.stopPropagation();
            startBlockLineDrag(hoveredLineElRef.current, e.clientX, e.clientY, true);
          }}
        />

        {enableSlashMenu && slash.visible && (
          <SlashCommandMenu
            slashMenuRef={slashMenuRef}
            slash={slash}
            filtered={getFilteredSlashCommands(slash.query)}
            onHoverIndex={(idx) => setSlash((prev) => ({ ...prev, index: idx }))}
            onSelect={executeSlashCommand}
          />
        )}

        <LinkInsertDialog
          linkDialogRef={linkDialogRef}
          linkInputRef={linkInputRef}
          linkTitleId={linkTitleId}
          linkModal={linkModal}
          onChangeUrl={(url) => setLinkModal((prev) => ({ ...prev, url }))}
          onClose={closeLinkDialog}
          onCommit={commitLinkDialog}
        />
      </div>
    );
  },
);
