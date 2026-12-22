// Screencap 1:1 配色、时间格式化与基础图标/截图原子组件（对应 Theme.swift & Components.swift）。

import { memo, useLayoutEffect, useRef, useState } from 'react';

import { assetUrl, srThumbUrl } from '@/lib/platform';
import type { SimpleFrameRef } from '@/lib/types';

export type SimpleSection = 'day' | 'timeline' | 'canvas' | 'threads';

/** Screencap Theme.swift 精确 10 组 Thread 身份色（深浅模式各作微调保证柔和不刺眼） */
export const SCREENCAP_MARKS: { bgLight: string; fgLight: string; fgDark: string }[] = [
  { bgLight: '#DBEAFE', fgLight: '#2563EB', fgDark: '#3B82F6' },
  { bgLight: '#EDE9FE', fgLight: '#7C3AED', fgDark: '#8249F0' },
  { bgLight: '#DCFCE7', fgLight: '#15803D', fgDark: '#3E8E4E' },
  { bgLight: '#FEF3C7', fgLight: '#B45309', fgDark: '#C47520' },
  { bgLight: '#FFE4E6', fgLight: '#E11D48', fgDark: '#DC3B58' },
  { bgLight: '#CFFAFE', fgLight: '#0E7490', fgDark: '#189AB4' },
  { bgLight: '#FFEDD5', fgLight: '#C2410C', fgDark: '#C85926' },
  { bgLight: '#CCFBF1', fgLight: '#0F766E', fgDark: '#1A948A' },
  { bgLight: '#FAE8FF', fgLight: '#A21CAF', fgDark: '#BD44C8' },
  { bgLight: '#ECFCCB', fgLight: '#4D7C0F', fgDark: '#65A30D' },
];

export function markColor(colorIndex: number, isDark = true): string {
  const idx = ((colorIndex % SCREENCAP_MARKS.length) + SCREENCAP_MARKS.length) % SCREENCAP_MARKS.length;
  const pair = SCREENCAP_MARKS[idx]!;
  return isDark ? pair.fgDark : pair.fgLight;
}

/** 对齐 Theme.swift durationText："38m"、"2h 05m" */
export function formatSimpleDuration(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000));
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return `${h}h ${String(m).padStart(2, '0')}m`;
  }
  return `${mins}m`;
}

export function formatClockHM(tsMs: number): string {
  const d = new Date(tsMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function shiftDayKey(dayKey: string, delta: number): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, (d || 1) + delta);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

export function formatDayChip(dayKey: string, isZh: boolean): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
  if (isZh) {
    const wd = dt.toLocaleDateString('zh-CN', { weekday: 'short' });
    return `${m}月${d}日 ${wd}`;
  }
  return dt.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short' });
}

export function formatFullDayHeading(dayKey: string, isZh: boolean): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
  if (isZh) {
    const wd = dt.toLocaleDateString('zh-CN', { weekday: 'long' });
    return `${m} 月 ${d} 日 ${wd}`;
  }
  return dt.toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'long' });
}

export function categoryLabel(cat: string, isZh: boolean): string {
  if (isZh) {
    switch (cat) {
      case 'work':
        return '工作';
      case 'study':
        return '学习';
      case 'leisure':
        return '休闲';
      case 'chores':
        return '杂务';
      default:
        return '工作';
    }
  }
  switch (cat) {
    case 'work':
      return 'Work';
    case 'study':
      return 'Study';
    case 'leisure':
      return 'Leisure';
    case 'chores':
      return 'Chores';
    default:
      return 'Work';
  }
}

export function clockFraction(tsMs: number, spanStart: number, spanEnd: number): number {
  const span = Math.max(60_000, spanEnd - spanStart);
  return Math.max(0, Math.min(1, (tsMs - spanStart) / span));
}

export function hourMarksInSpan(spanStart: number, spanEnd: number): number[] {
  if (spanEnd <= spanStart) return [];
  const stepHours = spanEnd - spanStart > 8 * 3600_000 ? 2 : 1;
  const stepMs = stepHours * 3600_000;
  // 按本地时区整点对齐，避免 UTC+5:30 等非整小时时区或夏令时偏移出现 :30 刻度
  const cursor = new Date(spanStart);
  cursor.setMinutes(0, 0, 0);
  if (cursor.getTime() < spanStart) {
    cursor.setHours(cursor.getHours() + 1);
  }
  if (stepHours > 1 && cursor.getHours() % stepHours !== 0) {
    cursor.setHours(cursor.getHours() + 1);
  }
  const marks: number[] = [];
  let guard = 0;
  while (cursor.getTime() <= spanEnd - stepMs / 4 && guard < 48) {
    const t = cursor.getTime();
    if (t >= spanStart) marks.push(t);
    cursor.setHours(cursor.getHours() + stepHours);
    guard += 1;
  }
  return marks;
}

/** 1:1 复刻 Components.swift:ThreadMark（优先真应用图标，失败或缺失时渲染极简首字徽章避免与色点重影） */
export function ThreadMark({
  iconRelPath,
  colorIndex,
  name,
  size = 20,
  isDark = true,
}: {
  iconRelPath?: string | null;
  colorIndex: number;
  name?: string;
  size?: number;
  isDark?: boolean;
}) {
  const src = assetUrl(iconRelPath ?? null);
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  const color = markColor(colorIndex, isDark);

  if (src && brokenSrc !== src) {
    return (
      <img
        src={src}
        alt=""
        draggable={false}
        onError={() => setBrokenSrc(src)}
        style={{
          width: Math.round(size * 0.88),
          height: Math.round(size * 0.88),
          borderRadius: Math.round(size * 0.22),
          objectFit: 'contain',
          flexShrink: 0,
        }}
      />
    );
  }

  const monogram = name?.trim().match(/[A-Za-z0-9\u4e00-\u9fff]/)?.[0]?.toUpperCase();
  return (
    <span
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.3),
        background: `${color}24`,
        color,
        fontSize: Math.max(9, Math.round(size * 0.52)),
        fontWeight: 600,
        lineHeight: 1,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      {monogram ?? (
        <span
          style={{
            width: Math.max(5, Math.round(size * 0.32)),
            height: Math.max(5, Math.round(size * 0.32)),
            borderRadius: '50%',
            background: color,
          }}
        />
      )}
    </span>
  );
}

export function formatAgo(tsMs: number, nowMs: number, isZh: boolean): string {
  const diffSec = Math.max(0, Math.round((nowMs - tsMs) / 1000));
  if (diffSec < 60) return isZh ? '刚刚' : 'just now';
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return isZh ? `${mins} 分钟前` : `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return isZh ? `${hrs} 小时前` : `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return isZh ? `${days} 天前` : `${days}d ago`;
}

/** 清洗悬停预览帧的原始子窗口标题（去浏览器尾巴、日/中/英多标签计数与無題/新标签页占位），空白时优雅回退到时刻标题 */
export function displayPreviewTitle(
  frameSubwindow: string | null | undefined,
  appName: string,
  fallbackTitle: string,
): string {
  let raw = (frameSubwindow ?? '').replace(/(?:\u200b|\u200c|\u200d|\ufeff)/g, '').trim();
  raw = raw
    .replace(/\s*-\s*(Tabbit Browser|Tabbit|Microsoft Edge|Google Chrome|Mozilla Firefox)$/i, '')
    .replace(/\s*-\s*(個人|个人|Personal|Work|職場|ゲスト)$/i, '')
    .replace(/\s*(および他\s*\d+\s*ページ|和另外\s*\d+\s*个页面|\s+and\s+\d+\s+more\s+pages?)$/i, '')
    .trim();
  const transient =
    !raw ||
    raw.toLowerCase() === appName.trim().toLowerCase() ||
    /^(無題|无标题|新标签页|新建标签页|空白页|新しいタブ|new tab|untitled|about:blank|loading\.{0,3})$/i.test(
      raw,
    );
  return transient ? fallbackTitle : raw;
}

/** 按目标时间戳在有序帧列表中挑选最近一帧（供时间轴块内与 DayStrip 实时扫帧预览） */
export function pickNearestFrame(
  frames: SimpleFrameRef[],
  atMs: number,
): { frame: SimpleFrameRef; index: number } | null {
  if (frames.length === 0) return null;
  let lo = 0;
  let hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid]!.tsMs < atMs) lo = mid + 1;
    else hi = mid;
  }
  let best = lo;
  if (
    lo > 0 &&
    Math.abs(frames[lo - 1]!.tsMs - atMs) <= Math.abs(frames[lo]!.tsMs - atMs)
  ) {
    best = lo - 1;
  }
  return { frame: frames[best]!, index: best };
}

const preloadedThumbs = new Set<string>();

/** 悬停进入时间块时静默预热该块抽样缩略图，避免来回拖动时出现加载迟滞 */
export function preloadThumbFrames(frames: SimpleFrameRef[]): void {
  if (typeof Image === 'undefined') return;
  let count = 0;
  for (const f of frames) {
    const url = srThumbUrl(f.id, f.fileRev, f.relPath);
    if (!url || preloadedThumbs.has(url)) continue;
    preloadedThumbs.add(url);
    if (preloadedThumbs.size > 400) {
      const first = preloadedThumbs.values().next().value;
      if (first) preloadedThumbs.delete(first);
    }
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    count += 1;
    if (count >= 24) break;
  }
}

/** 计算窗口级裁剪图在容器中的零畸变覆盖位置：
 *  - 对非贴边浮窗内收 0.4% 去除 Windows 圆角与透明边缘杂色；
 *  - 当窗口比卡片更高（cropAspect < boxAspect）时偏顶部锚定（保留标题栏、标签页与首屏主内容），避免居中裁掉窗头；
 *  - 老帧无 `windowCrop` 时返回 null，自然回退全屏 `object-fit: cover`。 */
function computeCropImgStyle(
  crop: [number, number, number, number] | null | undefined,
  imgW: number,
  imgH: number,
  boxAspect: number,
): React.CSSProperties | null {
  if (!crop || imgW <= 0 || imgH <= 0 || boxAspect <= 0) return null;
  const [rawX, rawY, rawW, rawH] = crop;
  if (rawW <= 0.14 || rawH <= 0.14 || (rawW > 0.96 && rawH > 0.96)) return null;

  // 非贴边浮窗轻微内收 0.4%，去掉 Windows 11 圆角阴影外圈露出的壁纸细边
  const padX = rawX > 0.01 && rawX + rawW < 0.99 ? Math.min(0.004, rawW * 0.02) : 0;
  const padY = rawY > 0.01 && rawY + rawH < 0.99 ? Math.min(0.004, rawH * 0.02) : 0;
  const cx = Math.min(0.95, Math.max(0, rawX + padX));
  const cy = Math.min(0.95, Math.max(0, rawY + padY));
  const cw = Math.max(0.12, Math.min(1 - cx, rawW - padX * 2));
  const ch = Math.max(0.12, Math.min(1 - cy, rawH - padY * 2));

  const imgAspect = imgW / imgH;
  const cropAspect = (cw * imgAspect) / ch;
  const centerX = cx + cw / 2;

  let wPct: number;
  let hPct: number;
  let rawLeft: number;
  let rawTop: number;

  if (cropAspect >= boxAspect) {
    // 窗口比卡片更宽：纵向铺满整个窗口高度，横向居中裁切
    hPct = 100 / ch;
    wPct = hPct * (imgAspect / boxAspect);
    rawLeft = 50 - centerX * wPct;
    rawTop = -cy * hPct;
  } else {
    // 窗口比卡片更高/偏方：横向铺满整个窗口宽度，纵向偏上锚定（保留 84% 顶对齐，确保窗头与主内容可见）
    wPct = 100 / cw;
    hPct = wPct * (boxAspect / imgAspect);
    rawLeft = -cx * wPct;
    const overflowY = Math.max(0, ch * hPct - 100);
    rawTop = -cy * hPct - overflowY * 0.16;
  }

  const left = Math.min(0, Math.max(100 - wPct, rawLeft));
  const top = Math.min(0, Math.max(100 - hPct, rawTop));

  return {
    position: 'absolute',
    width: `${wPct}%`,
    height: `${hPct}%`,
    left: `${left}%`,
    top: `${top}%`,
    maxWidth: 'none',
    maxHeight: 'none',
    objectFit: 'fill',
  };
}

/** 1:1 复刻 Components.swift:Screenshot（支持高清窗口级裁剪 + 缩略图失败自动回退原图 + 搜索词块真坐标黄框 `MatchMark`） */
export const SimpleShot = memo(function SimpleShot({
  frame,
  fullRes = false,
  thumbWidth = 420,
  useWindowCrop = false,
  scrubMode = false,
  keepVisibleOnSwitch = false,
  boxAspect = 16 / 10,
  preserveFrameAspect = false,
  matchRects,
  className = '',
  placeholderText,
}: {
  frame: SimpleFrameRef | null;
  fullRes?: boolean;
  thumbWidth?: 420 | 760;
  useWindowCrop?: boolean;
  scrubMode?: boolean;
  keepVisibleOnSwitch?: boolean;
  boxAspect?: number;
  preserveFrameAspect?: boolean;
  matchRects?: [number, number, number, number][];
  className?: string;
  placeholderText?: string;
}) {
  // 窗口裁剪面积偏小时先升档到 760px 高清缩略图（~1.5MB RGBA），仅在 fullRes 或极小浮窗（<32% 宽高）时取 4K 原图，
  // 避免未虚拟化网格一口气解码几十张 15–33MB 原图撑爆 GPU/Skia 内存
  const cropNeedsHdThumb = Boolean(
    useWindowCrop &&
      !scrubMode &&
      frame?.windowCrop &&
      (frame.windowCrop[2] < 0.72 || frame.windowCrop[3] < 0.72),
  );
  const effectiveThumbWidth: 420 | 760 = scrubMode
    ? 420
    : cropNeedsHdThumb
      ? 760
      : thumbWidth;
  const thumbUrl: string | null = frame
    ? (srThumbUrl(frame.id, frame.fileRev, frame.relPath, effectiveThumbWidth) ?? null)
    : null;
  const origUrl: string | null = frame ? (assetUrl(frame.relPath) ?? null) : null;
  const needsOrigForTinyCrop = Boolean(
    useWindowCrop &&
      !scrubMode &&
      frame?.windowCrop &&
      frame.windowCrop[2] < 0.32 &&
      frame.windowCrop[3] < 0.32,
  );
  const primarySrc = frame
    ? fullRes || needsOrigForTinyCrop
      ? (origUrl ?? thumbUrl)
      : (thumbUrl ?? origUrl)
    : null;
  const backupSrc =
    frame && primarySrc
      ? primarySrc === thumbUrl
        ? origUrl !== thumbUrl
          ? origUrl
          : null
        : thumbUrl !== origUrl
          ? thumbUrl
          : null
      : null;

  const [fallbackState, setFallbackState] = useState<{ key: string | null; stage: 0 | 1 | 2 }>({
    key: primarySrc,
    stage: 0,
  });
  const stage: 0 | 1 | 2 = fallbackState.key === primarySrc ? fallbackState.stage : 0;
  const src = stage === 0 ? primarySrc : stage === 1 ? backupSrc : null;

  const imgRef = useRef<HTMLImageElement | null>(null);
  const [loaded, setLoaded] = useState(false);

  useLayoutEffect(() => {
    if (scrubMode || keepVisibleOnSwitch) {
      setLoaded(true);
      return;
    }
    const el = imgRef.current;
    setLoaded(Boolean(el && el.complete && el.naturalWidth > 0));
  }, [keepVisibleOnSwitch, scrubMode, src]);

  const cropStyle =
    useWindowCrop && frame && !preserveFrameAspect
      ? computeCropImgStyle(frame.windowCrop, frame.width, frame.height, boxAspect)
      : null;

  const containerStyle: React.CSSProperties | undefined =
    preserveFrameAspect && frame && frame.width > 0 && frame.height > 0
      ? { aspectRatio: `${frame.width} / ${frame.height}` }
      : undefined;

  return (
    <div className={`sc-shot ${className}`} style={containerStyle}>
      {src ? (
        <>
          <img
            ref={imgRef}
            src={src}
            alt=""
            loading={scrubMode || keepVisibleOnSwitch ? 'eager' : 'lazy'}
            decoding={scrubMode ? 'sync' : 'async'}
            draggable={false}
            className="sc-shot__img"
            data-scrub={scrubMode || keepVisibleOnSwitch ? 'true' : undefined}
            data-cropped={cropStyle ? 'true' : undefined}
            style={{
              ...(cropStyle ?? undefined),
              opacity: scrubMode || keepVisibleOnSwitch || loaded ? 1 : 0,
            }}
            onLoad={() => setLoaded(true)}
            onError={() => {
              if (stage === 0 && backupSrc) {
                setFallbackState({ key: primarySrc, stage: 1 });
              } else {
                setFallbackState({ key: primarySrc, stage: 2 });
              }
            }}
          />
          {loaded &&
            matchRects &&
            matchRects.length > 0 &&
            matchRects.map(([rx, ry, rw, rh], idx) => (
              <span
                key={idx}
                aria-hidden="true"
                className="sc-match-mark"
                style={{
                  left: `calc(${(rx * 100).toFixed(3)}% - 3px)`,
                  top: `calc(${(ry * 100).toFixed(3)}% - 2px)`,
                  width: `calc(${(rw * 100).toFixed(3)}% + 6px)`,
                  height: `calc(${(rh * 100).toFixed(3)}% + 4px)`,
                }}
              />
            ))}
        </>
      ) : (
        <div className="sc-shot__empty">{placeholderText ?? ''}</div>
      )}
    </div>
  );
});
