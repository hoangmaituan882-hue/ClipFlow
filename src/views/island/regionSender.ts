// 灵动岛窗口裁剪区上报。
//
// 移植自 Bloom（https://github.com/little-systems/bloom ，GPL-3.0）的 src/windowRegion.ts：
// 区域变大立即生效；变小时把旧矩形再保留 holdMs，让收起动画不被提前裁掉。

export interface RegionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface HeldRegion {
  rects: RegionRect[];
  until: number;
}

export interface RegionState {
  key: string;
  current: RegionRect[];
  held: HeldRegion[];
}

/** 整像素、向外取整；完全落在窗口外时返回 null。 */
export function clipToWindow(rect: RegionRect, width: number, height: number): RegionRect | null {
  const left = Math.max(0, Math.floor(rect.x));
  const top = Math.max(0, Math.floor(rect.y));
  const right = Math.min(width, Math.ceil(rect.x + rect.width));
  const bottom = Math.min(height, Math.ceil(rect.y + rect.height));
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** 顶部居中悬挂的岛体在窗口里的盒子：pad 覆盖两侧凹形肩部和投影；悬浮形态下 topOffset > 0。 */
export function islandPillBox(
  windowWidth: number,
  targetWidth: number,
  targetHeight: number,
  padX: number,
  padBottom: number,
  topOffset = 0,
): RegionRect {
  const padTop = topOffset > 0 ? topOffset : 0;
  return {
    x: (windowWidth - targetWidth) / 2 - padX,
    y: Math.max(0, topOffset - padTop),
    width: targetWidth + padX * 2,
    height: targetHeight + padTop + padBottom,
  };
}

/** 伴随主胶囊左右漂浮的小圆泡盒子：并入裁剪区，保证小圆泡不被 SetWindowRgn 截断且能点中。 */
export function islandBubbleBoxes(
  windowWidth: number,
  pillWidth: number,
  pillHeight: number,
  topOffset: number,
  hasLeft: boolean,
  hasRight: boolean,
  bubbleSize = 34,
  gap = 10,
  pad = 10,
): RegionRect[] {
  const out: RegionRect[] = [];
  const pillLeft = (windowWidth - pillWidth) / 2;
  const pillRight = pillLeft + pillWidth;
  const y = Math.max(0, topOffset + (pillHeight - bubbleSize) / 2 - pad);
  const side = bubbleSize + pad * 2;
  if (hasLeft) {
    out.push({ x: pillLeft - gap - bubbleSize - pad, y, width: side, height: side });
  }
  if (hasRight) {
    out.push({ x: pillRight + gap - pad, y, width: side, height: side });
  }
  return out;
}

function regionKey(rects: RegionRect[]): string {
  return rects.map((r) => `${r.x},${r.y},${r.width},${r.height}`).join(';');
}

/**
 * 把当前需要的矩形并入区域：变大立即生效，变小时旧矩形保留 holdMs。
 * changed 表示要发送的区域与上一次不同；nextExpiry 是最早一块保留区域到期的时刻。
 */
export function nextRegion(
  state: RegionState,
  current: RegionRect[],
  now: number,
  holdMs: number,
): { state: RegionState; rects: RegionRect[]; changed: boolean; nextExpiry: number | null } {
  let held = state.held;
  if (state.current.length > 0 && regionKey(current) !== regionKey(state.current)) {
    held = [...held, { rects: state.current, until: now + holdMs }];
  }
  held = held.filter((h) => h.until > now);
  const rects = [...current, ...held.flatMap((h) => h.rects)];
  const key = regionKey(rects);
  const nextExpiry = held.length > 0 ? Math.min(...held.map((h) => h.until)) : null;
  return {
    state: { key, current, held },
    rects,
    changed: key !== state.key,
    nextExpiry,
  };
}

/** 按需发送区域；保留区域到期时自动重算一次。 */
export function createRegionSender(
  send: (rects: RegionRect[], toolbar: RegionRect[], width: number) => void,
  holdMs = 700,
) {
  let state: RegionState = { key: '', current: [], held: [] };
  let latest: RegionRect[] = [];
  let latestToolbar: RegionRect[] = [];
  let canvasWidth = 0;
  let toolbarKey = '';
  let timer: number | null = null;
  const update = (wanted: RegionRect[], toolbar: RegionRect[], width: number) => {
    if (canvasWidth !== width) {
      state = { key: '', current: [], held: [] };
      canvasWidth = width;
    }
    latest = wanted;
    latestToolbar = toolbar;
    const clip = (boxes: RegionRect[]) => boxes
      .map((r) => clipToWindow(r, width, window.innerHeight))
      .filter((r): r is RegionRect => r !== null);
    const next = nextRegion(state, clip(wanted), performance.now(), holdMs);
    state = next.state;
    const sides = clip(toolbar);
    const key = regionKey(sides);
    if (next.changed || toolbarKey !== key) send(next.rects, sides, width);
    toolbarKey = key;
    if (timer !== null) window.clearTimeout(timer);
    timer =
      next.nextExpiry === null
        ? null
        : window.setTimeout(() => update(latest, latestToolbar, canvasWidth), next.nextExpiry - performance.now() + 5);
  };
  return update;
}
