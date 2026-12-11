// 手写潦草划掉（Sketchy Hand-Drawn Strikethrough）引擎：
// - 为每条已完成待办按文本哈希确定性生成“略有歪斜、自然起伏 + 轻快回笔”的双层手绘笔迹路径
// - 通过 Range.getClientRects() 精准测量每行文字真实宽度（多行折行逐行划掉，绝不拖到右侧空白区）
// - 作为独立 contenteditable="false" / pointer-events: none SVG 浮层挂载于待办行壳内，零干扰正文编辑与光标

const SVG_NS = 'http://www.w3.org/2000/svg';

export interface SketchStrokeSpec {
  d: string;
  strokeWidth: number;
  opacity: number;
  length: number;
  delayMs: number;
}

/** 轻量确定性字符串哈希（确保相同待办在重绘时保持同一笔手写潦草形态，不同待办各具个性）。 */
export function hashStrikeSeed(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seededUnit(seed: number, step: number): number {
  let x = (seed + Math.imul(step + 1, 0x9e3779b1)) >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return (x >>> 0) / 4294967295;
}

/**
 * 为单行文字外框 `(x, y, w, h)` 生成两笔仿真手写潦草划掉路径：
 * 1) 主笔：略带斜度与有机顿挫的连续钢笔/圆珠笔划痕，首尾自然略探出文字 2–4px；
 * 2) 回笔：轻快潦草的反向/错位涂抹复划，营造真人随手涂掉待办的纸感。
 */
export function buildSketchyStrikePaths(
  x: number,
  y: number,
  w: number,
  h: number,
  seed: number,
  lineIdx = 0,
): SketchStrokeSpec[] {
  const safeW = Math.max(12, w);
  const safeH = Math.max(12, h);
  const s = (seed + Math.imul(lineIdx + 1, 131)) >>> 0;
  const jitter = (step: number, amp: number) => (seededUnit(s, step) - 0.5) * 2 * amp;

  const overL = 2.5 + seededUnit(s, 1) * 2.2;
  const overR = 3.0 + seededUnit(s, 2) * 3.2;
  const x0 = x - overL;
  const xEnd = x + safeW + overR;
  const span = xEnd - x0;

  // 主笔整体略微右上或右下倾斜，中段带 3 段有机弯曲波动（类似真实手腕带过纸面）
  const tilt = (seededUnit(s, 3) > 0.35 ? -1 : 1) * (1.2 + seededUnit(s, 4) * 1.9);
  const midY = y + safeH * (0.52 + jitter(5, 0.04));
  const yStart = midY - tilt * 0.55 + jitter(6, 0.9);
  const yEnd = midY + tilt * 0.55 + jitter(7, 1.1);

  const p1x = x0 + span * (0.28 + jitter(8, 0.04));
  const p1y = midY - tilt * 0.18 + jitter(9, 2.2);
  const p2x = x0 + span * (0.62 + jitter(10, 0.04));
  const p2y = midY + tilt * 0.22 + jitter(11, 2.4);
  const c1x = x0 + span * 0.14;
  const c1y = yStart + jitter(12, 2.1);
  const c2x = x0 + span * 0.45;
  const c2y = midY + jitter(13, 2.6);
  const c3x = x0 + span * 0.82;
  const c3y = yEnd + jitter(14, 2.2);

  const primaryD = `M ${x0.toFixed(1)} ${yStart.toFixed(1)} Q ${c1x.toFixed(1)} ${c1y.toFixed(1)} ${p1x.toFixed(1)} ${p1y.toFixed(1)} Q ${c2x.toFixed(1)} ${c2y.toFixed(1)} ${p2x.toFixed(1)} ${p2y.toFixed(1)} Q ${c3x.toFixed(1)} ${c3y.toFixed(1)} ${xEnd.toFixed(1)} ${yEnd.toFixed(1)}`;
  const primaryLen = Math.round(span * 1.08 + 8);

  // 第二笔：稍轻、略错位的随手回笔/小波浪涂抹（短词也自然不杂乱）
  const rx0 = x + safeW * (0.04 + seededUnit(s, 15) * 0.08);
  const rxEnd = x + safeW * (0.88 + seededUnit(s, 16) * 0.11);
  const rSpan = Math.max(10, rxEnd - rx0);
  const ryShift = (seededUnit(s, 17) > 0.5 ? 1 : -1) * (1.8 + seededUnit(s, 18) * 1.6);
  const ryStart = midY + ryShift + jitter(19, 1.1);
  const ryMid = midY - ryShift * 0.7 + jitter(20, 1.6);
  const ryEnd = midY + ryShift * 0.45 + jitter(21, 1.4);
  const rc1x = rx0 + rSpan * 0.34;
  const rc1y = ryMid + jitter(22, 2.5);
  const rc2x = rx0 + rSpan * 0.72;
  const rc2y = ryEnd - ryShift * 0.9 + jitter(23, 2.3);

  const secondaryD = `M ${rx0.toFixed(1)} ${ryStart.toFixed(1)} C ${rc1x.toFixed(1)} ${rc1y.toFixed(1)} ${rc2x.toFixed(1)} ${rc2y.toFixed(1)} ${rxEnd.toFixed(1)} ${ryEnd.toFixed(1)}`;
  const secondaryLen = Math.round(rSpan * 1.12 + 6);

  return [
    {
      d: primaryD,
      strokeWidth: 1.85,
      opacity: 0.84,
      length: primaryLen,
      delayMs: lineIdx * 55,
    },
    {
      d: secondaryD,
      strokeWidth: 1.25,
      opacity: 0.48,
      length: secondaryLen,
      delayMs: lineIdx * 55 + 65,
    },
  ];
}

interface VisualLineBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 用 Range.getClientRects() 精准提取待办正文每一条视觉行的文字像素范围（自动补偿父级缩放 transform，合并同行多段内联节点）。 */
function measureVisualLines(rowEl: HTMLElement, bodyEl: HTMLElement): VisualLineBox[] {
  const rowRect = rowEl.getBoundingClientRect();
  if (rowRect.width <= 0 || rowRect.height <= 0) return [];
  const text = (bodyEl.textContent ?? '').replace(/\u200B/g, '').trim();
  if (!text) return [];

  const scaleX = rowEl.offsetWidth > 0 ? rowRect.width / rowEl.offsetWidth : 1;
  const scaleY = rowEl.offsetHeight > 0 ? rowRect.height / rowEl.offsetHeight : 1;
  const safeSX = scaleX > 0.25 && scaleX < 4 ? scaleX : 1;
  const safeSY = scaleY > 0.25 && scaleY < 4 ? scaleY : 1;

  const range = document.createRange();
  range.selectNodeContents(bodyEl);
  const rects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 2);
  if (rects.length === 0) return [];

  const merged: { left: number; right: number; top: number; bottom: number }[] = [];
  for (const r of rects) {
    const existing = merged.find((m) => Math.abs(m.top - r.top) < Math.max(6, r.height * 0.45));
    if (existing) {
      existing.left = Math.min(existing.left, r.left);
      existing.right = Math.max(existing.right, r.right);
      existing.top = Math.min(existing.top, r.top);
      existing.bottom = Math.max(existing.bottom, r.bottom);
    } else {
      merged.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    }
  }

  return merged
    .sort((a, b) => a.top - b.top)
    .map((m) => ({
      x: (m.left - rowRect.left) / safeSX,
      y: (m.top - rowRect.top) / safeSY,
      w: Math.max(8, (m.right - m.left) / safeSX),
      h: Math.max(12, (m.bottom - m.top) / safeSY),
    }));
}

export interface ScribbleSyncOptions {
  rowSelector?: string;
  bodySelector?: string;
  isDone?: (row: HTMLElement) => boolean;
}

/**
 * 同步容器内所有已完成待办行的手写潦草 SVG 划掉浮层（支持编辑器、Markdown 预览与边缘牌组活字预览）。
 * 传入 `animateRow` 时仅对该刚勾选的待办播放一笔划过的落墨动画。
 */
export function syncTodoScribbleOverlays(
  root: HTMLElement,
  animateRow?: HTMLElement | null,
  options?: ScribbleSyncOptions,
): void {
  const isDefault = !options;
  // 零已完成待办且无旧划掉 SVG 时直接早退，彻底跳过 querySelectorAll 与 getBoundingClientRect
  if (
    isDefault &&
    !animateRow &&
    !root.querySelector('.hmn-rt-scribble') &&
    !root.querySelector('[data-todo="done"]')
  ) {
    return;
  }

  const rowSel = options?.rowSelector ?? '.hmn-rt-todo, .hmn-rt-inline-todo';
  const bodySel =
    options?.bodySelector ?? ':scope > .hmn-rt-todo-body, :scope > .hmn-rt-inline-todo-body';
  const checkDone = options?.isDone ?? ((row: HTMLElement) => row.dataset.todo === 'done');

  // 先彻底清理任何因 DOM 复用/块转换而残留的孤儿划掉 SVG，绝不让笔迹串到普通文本行上
  const existingScribbles = root.querySelectorAll<SVGSVGElement>('.hmn-rt-scribble');
  if (existingScribbles.length > 0) {
    for (const stale of Array.from(existingScribbles)) {
      const parent = stale.parentElement;
      if (!parent || !parent.matches(rowSel) || !checkDone(parent)) {
        stale.remove();
      }
    }
  }

  const rows = root.querySelectorAll<HTMLElement>(rowSel);
  if (rows.length === 0) return;
  for (const row of Array.from(rows)) {
    const existing = row.querySelector<SVGSVGElement>(':scope > .hmn-rt-scribble');
    if (!checkDone(row)) {
      existing?.remove();
      continue;
    }

    const bodyEl = row.querySelector<HTMLElement>(bodySel);
    if (!bodyEl) {
      existing?.remove();
      continue;
    }

    const lines = measureVisualLines(row, bodyEl);
    if (lines.length === 0) {
      existing?.remove();
      continue;
    }

    const textKey = (bodyEl.textContent ?? '').trim();
    const sig = `${textKey}|${lines.map((l) => `${Math.round(l.x)},${Math.round(l.y)},${Math.round(l.w)}`).join(';')}`;
    const shouldAnimate = animateRow === row;
    if (existing && existing.dataset.sig === sig && !shouldAnimate) {
      continue;
    }

    const svg = existing ?? document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', shouldAnimate ? 'hmn-rt-scribble is-drawing' : 'hmn-rt-scribble');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('contenteditable', 'false');
    svg.dataset.sig = sig;
    svg.textContent = '';

    const seed = hashStrikeSeed(textKey);
    lines.forEach((box, idx) => {
      const strokes = buildSketchyStrikePaths(box.x, box.y, box.w, box.h, seed, idx);
      for (const st of strokes) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', st.d);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', 'currentColor');
        path.setAttribute('stroke-width', String(st.strokeWidth));
        path.setAttribute('stroke-linecap', 'round');
        path.setAttribute('stroke-linejoin', 'round');
        path.setAttribute('stroke-opacity', String(st.opacity));
        path.style.setProperty('--sk-len', String(st.length));
        path.style.setProperty('--sk-delay', `${st.delayMs}ms`);
        svg.appendChild(path);
      }
    });

    if (!existing) {
      row.appendChild(svg);
    }
  }
}
