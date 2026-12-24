// NoteRichEditor 块级排序与行内时间块拖拽控制器：
// - 支持待办/列表/标题/正文行的行间重排、行内嵌入待办、段落拆分插入与行内 `@trigger` 块拖放落墨。

import { useCallback, useEffect, useRef, useState } from 'react';

import { syncCanvasTextAvoidance, type CanvasObstacleBox } from './noteCanvasAvoidance';
import { syncTodoScribbleOverlays } from './noteSketchStrike';
import {
  closestLineIn,
  createInlineTodoEl,
  createLineEl,
  createTodoEl,
  placeCaret,
  type BlockDragVisualState,
  type HoveredBlockGrip,
  type LineDropPlan,
  type TriggerHoverBarState,
} from './richEditorCodec';

export interface UseRichEditorDragOptions {
  editorRef: React.RefObject<HTMLDivElement>;
  wrapRef: React.RefObject<HTMLDivElement>;
  canvasObstaclesRef: React.MutableRefObject<CanvasObstacleBox[]>;
  suppressNextClickRef: React.MutableRefObject<boolean>;
  inkMorphTimerRef: React.MutableRefObject<number | null>;
  clearTrigHoverTimers: () => void;
  setTrigBar: React.Dispatch<React.SetStateAction<TriggerHoverBarState | null>>;
  decorateLivingTokens: () => void;
  emitCurrent: () => void;
}

const IDLE_DRAG_VIS: BlockDragVisualState = {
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
};

export function useRichEditorDrag({
  editorRef,
  wrapRef,
  canvasObstaclesRef,
  suppressNextClickRef,
  inkMorphTimerRef,
  clearTrigHoverTimers,
  setTrigBar,
  decorateLivingTokens,
  emitCurrent,
}: UseRichEditorDragOptions) {
  const dropRangeRef = useRef<Range | null>(null);
  const hoveredLineElRef = useRef<HTMLElement | null>(null);
  const lineDropPlanRef = useRef<LineDropPlan | null>(null);
  const activeCancelRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  const [blockGrip, setBlockGrip] = useState<HoveredBlockGrip | null>(null);
  const [dragVis, setDragVis] = useState<BlockDragVisualState>(IDLE_DRAG_VIS);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeCancelRef.current?.();
      activeCancelRef.current = null;
    };
  }, []);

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
        activeCancelRef.current = null;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        if (tiltDecayTimer !== null) window.clearTimeout(tiltDecayTimer);
        if (dragVisRaf !== null) window.cancelAnimationFrame(dragVisRaf);
        pendingDragVis = null;
        clearPartedLine();
        document.body.style.cursor = '';
        dragVisualEl.classList.remove('is-block-dragging');
        if (mountedRef.current) setDragVis(IDLE_DRAG_VIS);

        if (!dragging) return;
        window.setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 90);

        const plan = lineDropPlanRef.current;
        lineDropPlanRef.current = null;
        if (cancelled || !mountedRef.current || !plan || !el.contains(plan.targetLine)) return;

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
      activeCancelRef.current?.();
      activeCancelRef.current = () => finish(true);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    },
    [
      editorRef,
      wrapRef,
      canvasObstaclesRef,
      suppressNextClickRef,
      caretRangeFromPointCompat,
      clearTrigHoverTimers,
      setTrigBar,
      decorateLivingTokens,
      emitCurrent,
    ],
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
      const sourceEl = gripEl ? gripEl.closest<HTMLElement>('.hmn-rt-trig') : cdEl;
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
        activeCancelRef.current = null;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        if (tiltDecayTimer !== null) window.clearTimeout(tiltDecayTimer);
        if (trigVisRaf !== null) window.cancelAnimationFrame(trigVisRaf);
        pendingTrigVis = null;
        document.body.style.cursor = '';
        sourceEl.classList.remove('is-drag-source');
        if (mountedRef.current) setDragVis(IDLE_DRAG_VIS);

        if (!dragging) return;
        window.setTimeout(() => {
          suppressNextClickRef.current = false;
        }, 80);

        const targetRange = dropRangeRef.current;
        dropRangeRef.current = null;
        if (cancelled || !mountedRef.current || !targetRange || !el.contains(targetRange.startContainer)) return;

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
      activeCancelRef.current?.();
      activeCancelRef.current = () => finish(true);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    },
    [
      editorRef,
      wrapRef,
      suppressNextClickRef,
      inkMorphTimerRef,
      caretRangeFromPointCompat,
      clearTrigHoverTimers,
      setTrigBar,
      decorateLivingTokens,
      emitCurrent,
      startBlockLineDrag,
    ],
  );

  return {
    dragVis,
    blockGrip,
    setBlockGrip,
    hoveredLineElRef,
    startBlockLineDrag,
    handleEditorPointerDown,
  };
}
