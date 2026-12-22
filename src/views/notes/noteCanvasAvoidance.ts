// 纯 DOM 几何的自由画布避障排版（零 @chenglou/pretext 依赖，供 NoteRichEditor / NoteMarkdownView 轻量复用）。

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
