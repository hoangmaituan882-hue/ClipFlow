// 胶囊分段圆环图（交互式应用耗时分布卡片）：
// - 粗圆帽独立胶囊弧段，小占比自然收敛为正圆点，悬停时沿圆周弹性展开并微推邻段
// - 基于公共 `Spring1D` (240Hz) 驱动圆弧展开、径向微浮与欠阻尼细微晃动，静止自动停帧（0% CPU）
// - 中心读数采用 Emil 风格微模糊交叉融合（blur 4px + scale），点击任意胶囊直达应用详情

import { MoreHorizontal } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { prefersReducedMotion, Spring1D, type SpringConfig } from '@/lib/fluidSpring';
import { assetUrl } from '@/lib/platform';
import type { ScreenStage } from '@/lib/types';

import { formatDuration } from '../format';
import type { ToyboxAppItem } from './AppToyboxFooter';
import {
  CAPSULE_PALETTE,
  computeCapsuleTargets,
  describeCapsuleArc,
  polarPoint,
  RING_CX,
  RING_CY,
  RING_R,
  RING_STROKE,
  RING_VIEW,
} from './capsuleRingLayout';

interface CapsuleSlice {
  key: string;
  appId: number;
  name: string;
  iconRelPath: string | null;
  stage: ScreenStage | null;
  durationMs: number;
  isOther: boolean;
  paletteIdx: number;
}

interface SegmentSprings {
  start: Spring1D;
  end: Spring1D;
  lift: Spring1D;
  thick: Spring1D;
  wobble: Spring1D;
}

interface CenterSnapshot {
  key: string;
  top: string;
  value: string;
  sub: string;
  sensitive?: boolean;
}

const ARC_SPRING: SpringConfig = {
  response: 0.36,
  dampingFraction: 0.66,
  precision: 0.0008,
  velocityPrecision: 0.008,
};

const LIFT_SPRING: SpringConfig = {
  response: 0.3,
  dampingFraction: 0.56,
  precision: 0.02,
  velocityPrecision: 0.15,
};

const WOBBLE_SPRING: SpringConfig = {
  response: 0.3,
  dampingFraction: 0.34,
  precision: 0.04,
  velocityPrecision: 0.4,
};

function formatCompactDur(ms: number): string {
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h}h` : `${h}h${m}`;
}

export function AppCapsuleRingCard({
  title,
  periodCaption,
  apps,
  totalMs,
  onSelectApp,
  compact = false,
}: {
  title: string;
  periodCaption: string;
  apps: readonly ToyboxAppItem[];
  totalMs: number;
  onSelectApp?: (appId: number) => void;
  compact?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const clipUid = useId().replace(/:/g, '');

  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [pressedIdx, setPressedIdx] = useState<number | null>(null);

  const prevHoveredRef = useRef<number | null>(null);
  const springsRef = useRef<SegmentSprings[]>([]);
  const rafRef = useRef<number>(0);
  const lastTsRef = useRef<number>(0);

  const pathRefs = useRef<(SVGPathElement | null)[]>([]);
  const hitRefs = useRef<(SVGPathElement | null)[]>([]);
  const iconGroupRefs = useRef<(SVGGElement | null)[]>([]);
  const labelGroupRefs = useRef<(SVGGElement | null)[]>([]);

  // 聚合 Top 6 应用 + 第 7 段「其他」（最多 7 段，与视频 7 胶囊节奏一致）
  const slices = useMemo<CapsuleSlice[]>(() => {
    const dedup = new Map<string, ToyboxAppItem>();
    for (const a of apps) {
      if (a.durationMs <= 0) continue;
      const key = a.appId > 0 ? `app-${a.appId}` : `name-${a.name}`;
      const prev = dedup.get(key);
      if (!prev) dedup.set(key, { ...a });
      else {
        prev.durationMs += a.durationMs;
        if (!prev.iconRelPath && a.iconRelPath) prev.iconRelPath = a.iconRelPath;
      }
    }
    const sorted = Array.from(dedup.values()).sort((a, b) => b.durationMs - a.durationMs);
    if (sorted.length === 0) return [];

    const maxPrimary = sorted.length > 7 ? 6 : 7;
    const primary = sorted.slice(0, maxPrimary);
    const restMs = sorted.slice(maxPrimary).reduce((acc, a) => acc + a.durationMs, 0);

    const out: CapsuleSlice[] = primary.map((a, idx) => ({
      key: a.appId > 0 ? `app-${a.appId}` : `name-${a.name}-${idx}`,
      appId: a.appId,
      name: a.name,
      iconRelPath: a.iconRelPath,
      stage: a.stage,
      durationMs: a.durationMs,
      isOther: false,
      paletteIdx: idx % CAPSULE_PALETTE.length,
    }));

    if (restMs > 0) {
      out.push({
        key: 'other-slice',
        appId: 0,
        name: isZh ? '其他应用' : 'Other',
        iconRelPath: null,
        stage: null,
        durationMs: restMs,
        isOther: true,
        paletteIdx: Math.min(out.length, CAPSULE_PALETTE.length - 1),
      });
    }
    return out;
  }, [apps, isZh]);

  const weights = useMemo(() => slices.map((s) => s.durationMs), [slices]);
  const slicesSumMs = useMemo(
    () => Math.max(1, slices.reduce((acc, s) => acc + s.durationMs, 0)),
    [slices],
  );
  const displayTotalMs = totalMs > 0 ? totalMs : slicesSumMs;
  const targets = useMemo(() => computeCapsuleTargets(weights, hoveredIdx), [weights, hoveredIdx]);
  const sliceKeySig = useMemo(() => slices.map((s) => s.key).join('|'), [slices]);

  // 将当前全部弹簧状态一次性写回 SVG 路径与图标/文字变换（零 React 每帧重渲染）
  const paintFrame = useCallback(() => {
    const bank = springsRef.current;
    for (let i = 0; i < bank.length; i += 1) {
      const sp = bank[i]!;
      const r = RING_R + sp.lift.value;
      const strokeW = RING_STROKE + sp.thick.value;
      const startA = sp.start.value;
      const endA = sp.end.value;
      const sweep = Math.max(0.001, endA - startA);
      const midA = startA + sweep / 2;
      const wobbleDeg = sp.wobble.value;

      // 细微角度微晃同时轻柔作用于弧段本体，赋予果冻弹性体感
      const d = describeCapsuleArc(RING_CX, RING_CY, r, startA, endA);
      const pathEl = pathRefs.current[i];
      if (pathEl) {
        pathEl.setAttribute('d', d);
        pathEl.setAttribute('stroke-width', strokeW.toFixed(2));
        pathEl.setAttribute(
          'transform',
          Math.abs(wobbleDeg) > 0.02
            ? `rotate(${(wobbleDeg * 0.22).toFixed(2)} ${RING_CX} ${RING_CY})`
            : '',
        );
      }

      const hitEl = hitRefs.current[i];
      if (hitEl) {
        hitEl.setAttribute('d', d);
      }

      const isLong = sweep >= 0.78;
      const iconAngle = isLong ? endA - 0.04 : midA;
      const iconPos = polarPoint(RING_CX, RING_CY, r, iconAngle);
      const iconEl = iconGroupRefs.current[i];
      if (iconEl) {
        const iconRot = wobbleDeg * 1.15;
        iconEl.setAttribute(
          'transform',
          `translate(${iconPos.x.toFixed(2)} ${iconPos.y.toFixed(2)}) rotate(${iconRot.toFixed(2)})`,
        );
      }

      const labelEl = labelGroupRefs.current[i];
      if (labelEl) {
        if (isLong) {
          const labelAngle = startA + 0.09;
          const lp = polarPoint(RING_CX, RING_CY, r, labelAngle);
          labelEl.setAttribute(
            'transform',
            `translate(${lp.x.toFixed(2)} ${lp.y.toFixed(2)}) rotate(${(wobbleDeg * 0.45).toFixed(2)})`,
          );
          labelEl.style.opacity = '1';
        } else {
          labelEl.style.opacity = '0';
        }
      }
    }
  }, []);

  const stopLoop = useCallback(() => {
    if (rafRef.current !== 0) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
  }, []);

  const startLoop = useCallback(() => {
    if (rafRef.current !== 0) return;
    lastTsRef.current = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTsRef.current) / 1000));
      lastTsRef.current = now;
      let alive = false;
      for (const sp of springsRef.current) {
        if (sp.start.step(dt, ARC_SPRING)) alive = true;
        if (sp.end.step(dt, ARC_SPRING)) alive = true;
        if (sp.lift.step(dt, LIFT_SPRING)) alive = true;
        if (sp.thick.step(dt, LIFT_SPRING)) alive = true;
        if (sp.wobble.step(dt, WOBBLE_SPRING)) alive = true;
      }
      paintFrame();
      if (alive) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        rafRef.current = 0;
      }
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [paintFrame]);

  // 切片列表变化或首次挂载时对齐弹簧数量，并推向最新目标（含细微晃动脉冲）
  useLayoutEffect(() => {
    const n = targets.length;
    if (n === 0) {
      springsRef.current = [];
      stopLoop();
      return;
    }

    const reduced = prefersReducedMotion();
    const needsRebuild = springsRef.current.length !== n;

    if (needsRebuild || reduced) {
      springsRef.current = targets.map((tg, i) => {
        const isHov = hoveredIdx === i;
        return {
          start: new Spring1D(tg.startAngle),
          end: new Spring1D(tg.endAngle),
          lift: new Spring1D(isHov ? 3.5 : 0),
          thick: new Spring1D(isHov ? 2.4 : 0),
          wobble: new Spring1D(0),
        };
      });
      paintFrame();
      if (reduced) stopLoop();
      prevHoveredRef.current = hoveredIdx;
      return;
    }

    const prevHov = prevHoveredRef.current;
    prevHoveredRef.current = hoveredIdx;
    const dir =
      hoveredIdx !== null && prevHov !== null && hoveredIdx !== prevHov
        ? hoveredIdx > prevHov
          ? 1
          : -1
        : 1;

    for (let i = 0; i < n; i += 1) {
      const sp = springsRef.current[i]!;
      const tg = targets[i]!;
      const isHov = hoveredIdx === i;
      const isPressed = pressedIdx === i;
      sp.start.setTarget(tg.startAngle);
      sp.end.setTarget(tg.endAngle);
      sp.lift.setTarget(isPressed ? 1.2 : isHov ? 3.6 : 0);
      sp.thick.setTarget(isPressed ? 1.0 : isHov ? 2.6 : 0);
      sp.wobble.setTarget(0);

      // 悬停切换瞬间赋予本段细微弹性晃动脉冲 + 邻段轻度联动微震
      if (hoveredIdx !== prevHov) {
        if (isHov) {
          sp.wobble.velocity += dir * 135;
        } else if (hoveredIdx !== null) {
          const dist = Math.min(Math.abs(i - hoveredIdx), n - Math.abs(i - hoveredIdx));
          if (dist === 1) {
            sp.wobble.velocity += -dir * 34;
          }
        } else if (prevHov === i) {
          sp.wobble.velocity += -dir * 52;
        }
      }
    }

    startLoop();
  }, [targets, hoveredIdx, pressedIdx, sliceKeySig, paintFrame, startLoop, stopLoop]);

  useEffect(() => () => stopLoop(), [stopLoop]);

  // 中心读数快照 + 微模糊交叉融合（blur-morph crossfade）
  const activeSlice = hoveredIdx !== null ? slices[hoveredIdx] ?? null : null;
  const centerSnapshot = useMemo<CenterSnapshot>(() => {
    if (activeSlice) {
      const pct = Math.max(1, Math.round((activeSlice.durationMs / Math.max(1, displayTotalMs)) * 100));
      const stagePart = activeSlice.stage ? ` · ${t(`screenTime.stagesShort.${activeSlice.stage}`)}` : '';
      return {
        key: `${activeSlice.key}-${activeSlice.durationMs}`,
        top: activeSlice.name,
        value: formatDuration(activeSlice.durationMs),
        sub: `${pct}%${stagePart}`,
        sensitive: !activeSlice.isOther,
      };
    }
    return {
      key: `total-${periodCaption}-${displayTotalMs}`,
      top: periodCaption,
      value: formatDuration(displayTotalMs),
      sub: isZh ? '使用时长' : 'active',
      sensitive: false,
    };
  }, [activeSlice, displayTotalMs, isZh, periodCaption, t]);

  const [exitingCenter, setExitingCenter] = useState<CenterSnapshot | null>(null);
  const lastCenterRef = useRef<CenterSnapshot>(centerSnapshot);
  const exitTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (lastCenterRef.current.key !== centerSnapshot.key) {
      if (!prefersReducedMotion()) {
        setExitingCenter(lastCenterRef.current);
        if (exitTimerRef.current !== null) window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = window.setTimeout(() => {
          exitTimerRef.current = null;
          setExitingCenter(null);
        }, 210);
      }
      lastCenterRef.current = centerSnapshot;
    }
  }, [centerSnapshot]);

  useEffect(() => {
    return () => {
      if (exitTimerRef.current !== null) window.clearTimeout(exitTimerRef.current);
    };
  }, []);

  if (slices.length === 0) {
    return (
      <article className="st-card st-capring-card">
        <div className="st-card__head">
          <h3 className="st-card__title">{title}</h3>
          <span className="st-card__meta cn-numeric">—</span>
        </div>
        <div className="st-capring-empty">{isZh ? '暂无应用数据' : 'No app usage yet'}</div>
      </article>
    );
  }

  return (
    <article className={`st-card st-capring-card${compact ? ' is-compact' : ''}`}>
      <div className="st-card__head">
        <h3 className="st-card__title">{title}</h3>
        <span className="st-card__meta cn-numeric">
          {isZh ? `共 ${slices.length} 项` : `${slices.length} items`}
        </span>
      </div>

      <div
        className="st-capring-stage"
        onMouseLeave={() => {
          setHoveredIdx(null);
          setPressedIdx(null);
        }}
      >
        <svg
          viewBox={`0 0 ${RING_VIEW} ${RING_VIEW}`}
          className="st-capring-svg"
          role="img"
          aria-label={title}
        >
          <defs>
            {slices.map((s, idx) => (
              <clipPath key={`clip-${s.key}`} id={`${clipUid}-ico-${idx}`}>
                <rect x="-9" y="-9" width="18" height="18" rx="4.5" />
              </clipPath>
            ))}
          </defs>

          {slices.map((slice, idx) => {
            const pal = CAPSULE_PALETTE[slice.paletteIdx] ?? CAPSULE_PALETTE[0]!;
            const isFocused = hoveredIdx === null || hoveredIdx === idx;
            const isHovered = hoveredIdx === idx;
            const iconSrc = assetUrl(slice.iconRelPath);
            const canClick = Boolean(onSelectApp && slice.appId > 0);
            const initTarget = targets[idx] ?? {
              startAngle: 0,
              endAngle: 0.001,
              sweep: 0.001,
              midAngle: 0,
            };
            const initD = describeCapsuleArc(
              RING_CX,
              RING_CY,
              RING_R,
              initTarget.startAngle,
              initTarget.endAngle,
            );

            return (
              <g
                key={slice.key}
                className={`st-capring-seg${isFocused ? ' is-lit' : ' is-muted'}${isHovered ? ' is-hovered' : ''}`}
                style={
                  {
                    '--cap-fill-light': pal.light,
                    '--cap-fill-dark': pal.dark,
                    '--cap-ink-light': pal.inkLight,
                    '--cap-ink-dark': pal.inkDark,
                    cursor: canClick ? 'pointer' : 'default',
                  } as React.CSSProperties
                }
                onMouseEnter={() => setHoveredIdx(idx)}
                onPointerDown={() => setPressedIdx(idx)}
                onPointerUp={() => setPressedIdx(null)}
                onClick={() => {
                  if (canClick) onSelectApp?.(slice.appId);
                }}
              >
                {/* 可见圆帽胶囊路径 */}
                <path
                  ref={(el) => {
                    pathRefs.current[idx] = el;
                  }}
                  d={initD}
                  fill="none"
                  strokeWidth={RING_STROKE}
                  strokeLinecap="round"
                  className="st-capring-arc"
                />

                {/* 略加宽的透明命中区，防止悬停临界抖动 */}
                <path
                  ref={(el) => {
                    hitRefs.current[idx] = el;
                  }}
                  d={initD}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={RING_STROKE + 8}
                  strokeLinecap="round"
                />

                {/* 长弧端内嵌精简时长标注 */}
                <g
                  ref={(el) => {
                    labelGroupRefs.current[idx] = el;
                  }}
                  className="st-capring-inlabel"
                  style={{ opacity: 0, pointerEvents: 'none' }}
                >
                  <text
                    x="0"
                    y="3.5"
                    textAnchor="middle"
                    className="st-capring-inlabel__txt cn-numeric"
                  >
                    {formatCompactDur(slice.durationMs)}
                  </text>
                </g>

                {/* 胶囊内嵌应用图标（长弧放于末端圆帽，短弧/圆点居中） */}
                <g
                  ref={(el) => {
                    iconGroupRefs.current[idx] = el;
                  }}
                  className="st-capring-ico"
                  style={{ pointerEvents: 'none' }}
                >
                  {slice.isOther ? (
                    <g transform="translate(-7.5 -7.5)" className="st-capring-ico__svg">
                      <MoreHorizontal size={15} strokeWidth={2.2} />
                    </g>
                  ) : iconSrc ? (
                    <g className="st-sensitive">
                      <rect
                        x="-10.5"
                        y="-10.5"
                        width="21"
                        height="21"
                        rx="5.5"
                        className="st-capring-ico__badge"
                      />
                      <image
                        href={iconSrc}
                        x="-9"
                        y="-9"
                        width="18"
                        height="18"
                        clipPath={`url(#${clipUid}-ico-${idx})`}
                      />
                    </g>
                  ) : (
                    <text
                      x="0"
                      y="4.5"
                      textAnchor="middle"
                      className="st-capring-ico__glyph st-sensitive"
                    >
                      {slice.name.slice(0, 1).toUpperCase()}
                    </text>
                  )}
                </g>
              </g>
            );
          })}
        </svg>

        {/* 中心微模糊交叉融合读数（Emil blur-morph crossfade） */}
        <div className="st-capring-center" aria-live="polite">
          {exitingCenter && (
            <div
              key={`exit-${exitingCenter.key}`}
              className="st-capring-center__layer is-exiting"
              aria-hidden="true"
            >
              <span className={`st-capring-center__top cn-truncate${exitingCenter.sensitive ? ' st-sensitive' : ''}`}>
                {exitingCenter.top}
              </span>
              <strong className="st-capring-center__val cn-numeric">{exitingCenter.value}</strong>
              <span className="st-capring-center__sub cn-numeric">{exitingCenter.sub}</span>
            </div>
          )}

          <div
            key={`cur-${centerSnapshot.key}`}
            className="st-capring-center__layer is-current"
          >
            <span className={`st-capring-center__top cn-truncate${centerSnapshot.sensitive ? ' st-sensitive' : ''}`}>
              {centerSnapshot.top}
            </span>
            <strong className="st-capring-center__val cn-numeric">{centerSnapshot.value}</strong>
            <span className="st-capring-center__sub cn-numeric">{centerSnapshot.sub}</span>
          </div>
        </div>
      </div>
    </article>
  );
}
