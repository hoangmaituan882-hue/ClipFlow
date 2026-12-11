// 基于 @chenglou/pretext 的便签实时文字环绕图片排版引擎（零 DOM 回流、120fps 跟手重排）：
// 1) computeSmartFloatWidthPct：用 Pretext 离线测量每行自然宽度，左侧仅写寥寥数语时自动给右侧图片分配更舒展的自适应占比；
// 2) computePretextWrappedLayout：逐行调用 layoutNextLineRange + materializeLineRange，按拖拽/缩放中图片障碍矩形动态收窄相交行宽度；
// 3) PretextLiveWrapOverlay：拖拽或缩放侧边环绕图片时实时展示零卡顿流式图文绕排，松手无缝交回原生可编辑 DOM。

import {
  layoutNextLineRange,
  materializeLineRange,
  measureLineStats,
  prepareWithSegments,
  type LayoutCursor,
} from '@chenglou/pretext';
import { useMemo } from 'react';

export interface CanvasObstacleBox {
  id?: string;
  /** 相对正文内容区左缘的像素偏移（px） */
  left: number;
  /** 相对正文内容区顶缘的像素偏移（px） */
  top: number;
  width: number;
  height: number;
  gapX?: number;
  gapY?: number;
}

export interface FloatObstacleRect {
  side: 'left' | 'right' | 'free';
  /** 自由画布模式下相对正文内容区左缘偏移（px）；缺省时按 side 自动贴左/贴右 */
  left?: number;
  /** 相对于正文容器顶部的偏移（px） */
  top: number;
  width: number;
  height: number;
  gap?: number;
  gapY?: number;
  /** 实时预览的图片地址（可选） */
  src?: string;
  /** 预览槽类型与标签（图片 / 语音小胶囊） */
  kind?: 'photo' | 'voice';
  badge?: string;
  /** 正文内容区实际可用宽度（px），与 obstacle.width 同源测量 */
  containerWidth?: number;
}

export interface PretextWrappedLine {
  text: string;
  x: number;
  y: number;
  width: number;
  maxWidth: number;
  isTodo: boolean;
  todoDone: boolean;
  isHeading: boolean;
  wrappedAround: boolean;
}

const TODO_PREFIX_RE = /^\s*[-*+]\s+\[([ xX])\]\s?(.*)$/;
const BULLET_PREFIX_RE = /^\s*[-*+]\s+(.*)$/;
const HEADING_PREFIX_RE = /^(#{1,3})\s+(.*)$/;

function stripInlineMdForMeasure(raw: string): string {
  return raw
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/<\/?u>/gi, '')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1');
}

function canUseCanvasMeasure(): boolean {
  if (typeof document === 'undefined' && typeof OffscreenCanvas === 'undefined') return false;
  if (typeof OffscreenCanvas !== 'undefined') {
    try {
      const c = new OffscreenCanvas(1, 1);
      if (c.getContext('2d')) return true;
    } catch {
      // fall through
    }
  }
  if (typeof document !== 'undefined') {
    try {
      const c = document.createElement('canvas');
      if (c.getContext('2d')) return true;
    } catch {
      // fall through
    }
  }
  return false;
}

/** 根据字体大小与中英文字符估算宽度（供无 Canvas 的单测/降级环境使用）。 */
function fallbackCharWidth(ch: string, fontSizePx: number): number {
  const code = ch.codePointAt(0) ?? 0;
  const isWide =
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xff00 && code <= 0xffef);
  return isWide ? fontSizePx * 1.0 : fontSizePx * 0.56;
}

function parseFontSizePx(font: string): number {
  const m = font.match(/(\d+(?:\.\d+)?)px/);
  return m ? Number(m[1]) : 16;
}

/**
 * 利用 `@chenglou/pretext` 离线测量便签正文实际行宽，为靠左/靠右环绕图片计算最优雅的初始宽度占比（36%–56%）：
 * - 左边只写了两三个字时，右边空白宽裕，图片自动给到 50%–56%；
 * - 正文较饱满时，图片克制收缩到 40%–46%，保证左侧文字阅读从容不局促。
 */
export function computeSmartFloatWidthPct(
  text: string,
  font: string,
  containerWidth: number,
): number {
  const safeW = Math.max(180, containerWidth);
  const rawLines = text
    .split(/\r?\n/)
    .map((l) => {
      const tm = l.match(TODO_PREFIX_RE);
      if (tm) return stripInlineMdForMeasure(tm[2] ?? '');
      const bm = l.match(BULLET_PREFIX_RE);
      if (bm) return stripInlineMdForMeasure(bm[1] ?? '');
      const hm = l.match(HEADING_PREFIX_RE);
      if (hm) return stripInlineMdForMeasure(hm[2] ?? '');
      return stripInlineMdForMeasure(l);
    })
    .filter((l) => l.trim().length > 0)
    .slice(0, 6);

  if (rawLines.length === 0) return 52;

  const fontSizePx = parseFontSizePx(font);
  const usePretext = canUseCanvasMeasure();
  let longestLinePx = 0;

  for (const line of rawLines) {
    if (usePretext) {
      try {
        const prepared = prepareWithSegments(line, font);
        const stats = measureLineStats(prepared, safeW);
        longestLinePx = Math.max(longestLinePx, stats.maxLineWidth);
        continue;
      } catch {
        // fallback below
      }
    }
    const approx = Array.from(line).reduce((s, ch) => s + fallbackCharWidth(ch, fontSizePx), 0);
    longestLinePx = Math.max(longestLinePx, Math.min(safeW, approx));
  }

  // 右侧实际可利用空白：留出 14px 呼吸间距，再映射到舒适的 38%..56% 范围
  const freeRightPx = Math.max(0, safeW - longestLinePx - 14);
  const freePct = (freeRightPx / safeW) * 100;
  if (freePct >= 54) return 54;
  if (freePct >= 44) return Math.round(freePct);
  return 44;
}

/**
 * 基于 `@chenglou/pretext` 的二维自由画布避障排版求解器（纯数学零 DOM 回流）：
 * - 支持任意 `(left, top, width, height)` 障碍矩形（左右贴边、右侧空白任意高度、或夹在两行文字中间）；
 * - 遇到位于左右留白中的障碍物时，自动选取宽阔侧通道进行逐行收窄绕排；
 * - 遇到横跨居中（左右通道都不足 `56px`）的障碍物时，自动将下一行平滑跳到障碍物底部下方，实现「插在两行文字之间」！
 */
export function computePretextWrappedLayout(
  text: string,
  font: string,
  lineHeight: number,
  containerWidth: number,
  obstacleOrList: FloatObstacleRect | FloatObstacleRect[],
): { lines: PretextWrappedLine[]; totalHeight: number } {
  const safeW = Math.max(120, containerWidth);
  const safeLH = Math.max(16, lineHeight);
  const fontSizePx = parseFontSizePx(font);
  const usePretext = canUseCanvasMeasure();
  const rawList = Array.isArray(obstacleOrList) ? obstacleOrList : [obstacleOrList];

  const obstacles = rawList
    .map((ob) => {
      const gapX = ob.gap ?? 12;
      const gapY = ob.gapY ?? 6;
      const clampedW = Math.max(24, Math.min(safeW, ob.width));
      const left =
        ob.left !== undefined
          ? Math.max(0, Math.min(safeW - clampedW, ob.left))
          : ob.side === 'right'
            ? Math.max(0, safeW - clampedW)
            : 0;
      return {
        left,
        top: Math.max(0, ob.top),
        width: clampedW,
        height: Math.max(20, ob.height),
        gapX,
        gapY,
      };
    })
    .sort((a, b) => a.top - b.top);

  const MIN_CORRIDOR = 56;
  const result: PretextWrappedLine[] = [];
  let y = 0;

  /** 计算从 `startY` 起可容纳一行文字的几何通道；若居中障碍阻断整行，自动下移 `y` 越过该障碍。 */
  const resolveSlot = (startY: number, extraIndent: number) => {
    let curY = startY;
    for (let jump = 0; jump < 12; jump += 1) {
      let jumped = false;
      let leftBound = extraIndent;
      let rightBound = safeW;
      let wrapped = false;

      for (const ob of obstacles) {
        // 障碍物顶缘若低于该行 65% 基线以下，说明贴纸紧贴在该行正下方，不误把上方行推到侧面
        const overlaps = curY < ob.top + ob.height + ob.gapY - 2 && ob.top < curY + safeLH * 0.65;
        if (!overlaps) continue;
        const leftAvail = ob.left - ob.gapX - leftBound;
        const rightStart = ob.left + ob.width + ob.gapX;
        const rightAvail = rightBound - rightStart;

        if (leftAvail < MIN_CORRIDOR && rightAvail < MIN_CORRIDOR) {
          curY = Math.ceil(ob.top + ob.height + ob.gapY);
          jumped = true;
          break;
        }
        wrapped = true;
        if (leftAvail >= rightAvail) {
          rightBound = Math.min(rightBound, ob.left - ob.gapX);
        } else {
          leftBound = Math.max(leftBound, rightStart + extraIndent);
        }
      }

      if (!jumped) {
        return {
          y: curY,
          x: leftBound,
          maxWidth: Math.max(40, rightBound - leftBound),
          wrapped,
        };
      }
    }
    return { y: curY, x: extraIndent, maxWidth: Math.max(40, safeW - extraIndent), wrapped: false };
  };

  const paragraphs = text.split(/\r?\n/);
  for (const raw of paragraphs) {
    const todoM = raw.match(TODO_PREFIX_RE);
    const bulletM = !todoM ? raw.match(BULLET_PREFIX_RE) : null;
    const headM = !todoM && !bulletM ? raw.match(HEADING_PREFIX_RE) : null;

    const isTodo = Boolean(todoM);
    const todoDone = todoM ? todoM[1] === 'x' || todoM[1] === 'X' : false;
    const isHeading = Boolean(headM);
    const clean = stripInlineMdForMeasure(
      todoM ? (todoM[2] ?? '') : bulletM ? `• ${bulletM[1] ?? ''}` : headM ? (headM[2] ?? '') : raw,
    );
    const indent = isTodo ? 22 : 0;

    if (!clean.trim()) {
      y += safeLH * 0.72;
      continue;
    }

    if (usePretext) {
      try {
        const prepared = prepareWithSegments(clean, font);
        let cursor: LayoutCursor = { segmentIndex: 0, graphemeIndex: 0 };
        let paraLineIdx = 0;
        let guard = 0;
        while (guard < 160) {
          guard += 1;
          const slot = resolveSlot(y, indent);
          y = slot.y;
          const range = layoutNextLineRange(prepared, slot.maxWidth, cursor);
          if (!range) break;
          const line = materializeLineRange(prepared, range);
          result.push({
            text: line.text,
            x: slot.x,
            y,
            width: line.width,
            maxWidth: slot.maxWidth,
            isTodo: isTodo && paraLineIdx === 0,
            todoDone,
            isHeading,
            wrappedAround: slot.wrapped,
          });
          cursor = range.end;
          y += safeLH;
          paraLineIdx += 1;
        }
        continue;
      } catch {
        // fallback below
      }
    }

    let paraLineIdx = 0;
    const chars = Array.from(clean);
    let idx = 0;
    while (idx < chars.length) {
      const slot = resolveSlot(y, indent);
      y = slot.y;
      const limit = Math.max(24, slot.maxWidth);
      let acc = '';
      let w = 0;
      while (idx < chars.length) {
        const ch = chars[idx]!;
        const cw = fallbackCharWidth(ch, fontSizePx);
        if (acc.length > 0 && w + cw > limit) break;
        acc += ch;
        w += cw;
        idx += 1;
      }
      result.push({
        text: acc,
        x: slot.x,
        y,
        width: w,
        maxWidth: limit,
        isTodo: isTodo && paraLineIdx === 0,
        todoDone,
        isHeading,
        wrappedAround: slot.wrapped,
      });
      y += safeLH;
      paraLineIdx += 1;
    }
  }

  const maxObBottom = obstacles.reduce((acc, ob) => Math.max(acc, ob.top + ob.height + 10), 0);
  return {
    lines: result,
    totalHeight: Math.max(y, maxObBottom),
  };
}

/**
 * 为原生可编辑 DOM（`.hmn-rt-editor` 内各 `.hmn-rt-line`）施加无抖动二维避让排版：
 * - 采用累加几何 `flowY` 单趟求解，绝不在每帧先清空 `marginTop` 再读取 `offsetTop`，
 *   彻底根除 CSS transition 插值期间的反馈振荡与闪跳；
 * - 对待办/列表行保留至少 `78px` 安全通道（普通行 `64px`），杜绝右侧文字或待办项被裁切溢出；
 * - 障碍物横跨居中时仅对首条相交行施加 `marginTop` 平滑让位，后续行自然顺流跟下。
 */
export function syncCanvasTextAvoidance(
  editorEl: HTMLElement,
  obstacles: CanvasObstacleBox[],
  lineSelector = ':scope > div, :scope > p',
): void {
  const lines = Array.from(editorEl.querySelectorAll<HTMLElement>(lineSelector));
  if (lines.length === 0) return;

  if (obstacles.length === 0) {
    for (const line of lines) {
      if (line.style.marginTop) line.style.marginTop = '';
      if (line.style.paddingLeft) line.style.paddingLeft = '';
      if (line.style.paddingRight) line.style.paddingRight = '';
    }
    return;
  }

  const containerW = editorEl.clientWidth;
  if (containerW <= 0) return;
  const sortedObs = [...obstacles].sort((a, b) => a.top - b.top);

  // 若 contentEditable 首行存在未被 div 包裹的裸文本节点，累加其高度，保证后续行 y 坐标精准对齐
  let flowY = 0;
  const firstLine = lines[0];
  if (
    firstLine &&
    firstLine.previousSibling &&
    typeof document !== 'undefined' &&
    typeof document.createRange === 'function'
  ) {
    try {
      const preRange = document.createRange();
      preRange.setStart(editorEl, 0);
      preRange.setEndBefore(firstLine);
      const preRect = preRange.getBoundingClientRect();
      if (preRect.height > 0) flowY = Math.ceil(preRect.height);
    } catch {
      // ignore
    }
  }

  for (const line of lines) {
    const isHeading = Boolean(line.dataset?.heading) || line.classList.contains('hmn-md__h');
    const isPrefixed =
      line.classList.contains('hmn-rt-todo') ||
      line.classList.contains('hmn-rt-bullet') ||
      line.classList.contains('hmn-md__todo') ||
      line.classList.contains('hmn-md__li');
    const minCorridor = Math.min(containerW, isPrefixed ? 78 : 64);
    const headTopMargin = isHeading ? 2 : 0;
    const headBottomMargin = isHeading ? 3 : 0;
    const lineH = Math.max(18, line.offsetHeight);

    let curTop = flowY + headTopMargin;
    let targetMarginTop = 0;
    let targetPl = 0;
    let targetPr = 0;

    for (const ob of sortedObs) {
      const gapX = ob.gapX ?? 12;
      const gapY = ob.gapY ?? 6;
      // 障碍物顶缘若落在本行 65% 基线下方（仅擦到行距留白），视为位于本行正下方，绝不误把本行推向侧面
      const overlaps = curTop < ob.top + ob.height + gapY - 2 && ob.top < curTop + lineH * 0.65;
      if (!overlaps) continue;

      const leftRoom = ob.left - gapX;
      const rightRoom = containerW - (ob.left + ob.width + gapX);
      if (leftRoom < minCorridor && rightRoom < minCorridor) {
        const nextTop = Math.ceil(ob.top + ob.height + gapY);
        if (nextTop > curTop) {
          targetMarginTop += nextTop - curTop;
          curTop = nextTop;
        }
      } else if (leftRoom >= rightRoom) {
        const pr = Math.max(0, Math.min(containerW - minCorridor, Math.ceil(containerW - ob.left + gapX)));
        if (pr > targetPr) targetPr = pr;
      } else {
        const pl = Math.max(0, Math.min(containerW - minCorridor, Math.ceil(ob.left + ob.width + gapX)));
        if (pl > targetPl) targetPl = pl;
      }
    }

    const mtStr = targetMarginTop > 0 ? `${targetMarginTop}px` : '';
    const plStr = targetPl > 0 ? `${targetPl}px` : '';
    const prStr = targetPr > 0 ? `${targetPr}px` : '';
    if (line.style.marginTop !== mtStr) line.style.marginTop = mtStr;
    if (line.style.paddingLeft !== plStr) line.style.paddingLeft = plStr;
    if (line.style.paddingRight !== prStr) line.style.paddingRight = prStr;

    const settledH = Math.max(18, line.offsetHeight);
    flowY = curTop + settledH + headBottomMargin;
  }
}

export interface PretextLiveWrapOverlayProps {
  text: string;
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  containerWidth: number;
  obstacle: FloatObstacleRect;
}

/**
 * 拖拽/缩放侧边环绕图片时的 Pretext 120fps 实时流式绕排层：
 * 直接按 `@chenglou/pretext` 算出的逐行坐标渲染，零 DOM 回流、丝滑跟手。
 */
export function PretextLiveWrapOverlay({
  text,
  fontFamily,
  fontSize,
  fontWeight,
  containerWidth,
  obstacle,
}: PretextLiveWrapOverlayProps) {
  const lineHeight = Math.round(fontSize * 1.5);
  const canvasFont = `${fontWeight} ${fontSize}px ${fontFamily}`;
  const effectiveWidth = obstacle.containerWidth ?? containerWidth;

  const layout = useMemo(
    () => computePretextWrappedLayout(text, canvasFont, lineHeight, effectiveWidth, obstacle),
    [canvasFont, effectiveWidth, lineHeight, obstacle, text],
  );

  const boxLeft =
    obstacle.left !== undefined
      ? Math.max(0, Math.min(effectiveWidth - obstacle.width, obstacle.left))
      : obstacle.side === 'right'
        ? Math.max(0, effectiveWidth - obstacle.width)
        : 0;

  const slotLabel =
    obstacle.badge ??
    (obstacle.kind === 'voice'
      ? '松手放置语音'
      : obstacle.side === 'free'
        ? '松手放置此处'
        : obstacle.side === 'right'
          ? '靠右环绕'
          : '靠左环绕');

  return (
    <div
      className="hmn-pretext-stage"
      style={{
        height: layout.totalHeight,
        fontFamily,
        fontSize,
        fontWeight,
        lineHeight: `${lineHeight}px`,
      }}
      aria-hidden="true"
    >
      <div
        className={`hmn-pretext-slot hmn-pretext-slot--${obstacle.side}${
          obstacle.kind === 'voice' ? ' is-voice' : ''
        }`}
        style={{
          left: boxLeft,
          top: obstacle.top,
          width: obstacle.width,
          height: obstacle.height,
        }}
      >
        {obstacle.src && <img src={obstacle.src} alt="" draggable={false} />}
        <span className="hmn-pretext-slot__badge">{slotLabel}</span>
      </div>

      {layout.lines.map((line, i) => (
        <div
          key={i}
          className={`hmn-pretext-line${line.isHeading ? ' is-heading' : ''}${
            line.todoDone ? ' is-done' : ''
          }`}
          style={{
            transform: `translate3d(${line.x}px, ${line.y}px, 0)`,
            maxWidth: line.maxWidth,
          }}
        >
          {line.isTodo && (
            <span className={`hmn-pretext-cb${line.todoDone ? ' is-done' : ''}`} />
          )}
          <span>{line.text}</span>
        </div>
      ))}
    </div>
  );
}
