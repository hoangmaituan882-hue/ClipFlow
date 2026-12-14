// 总览（日 / 周 / 月）100% 全宽贴底「沉浸式应用积木池」底栏（灵感源自 Pond 物理图标沙盒）：
// - 全宽覆盖窗口底部，极淡建筑方格底纹，积木边长按应用使用时长平方根自然映射
// - 滚入视口才触发轻落（IntersectionObserver），落地静止 ~450ms 自动休眠（待机 0% CPU）
// - 左键抓起抛掷/撞散，轻点直达应用详情，滚轮绝不劫持页面滚动；支持「自由堆叠 ⇄ 按分期 4 槽」与「摇一摇」

import { Columns4, Layers, Shuffle } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { prefersReducedMotion } from '@/lib/fluidSpring';
import { assetUrl } from '@/lib/platform';
import type { ScreenStage } from '@/lib/types';

import { fallbackColorForName, formatDuration, stageColorVar } from '../format';
import { computeToyboxSizes, type ToyboxMode, ToyboxWorld } from './toyboxPhysics';

export interface ToyboxAppItem {
  appId: number;
  name: string;
  iconRelPath: string | null;
  dominantColor: string | null;
  stage: ScreenStage;
  durationMs: number;
}

const MODE_STORAGE_KEY = 'clipflow.screenTime.toyboxMode.v1';
const STAGE_BUCKETS: ScreenStage[] = ['flow', 'create', 'browse', 'distract'];

function loadToyboxMode(): ToyboxMode {
  try {
    const raw = localStorage.getItem(MODE_STORAGE_KEY);
    if (raw === 'buckets' || raw === 'free') return raw;
  } catch {
    // ignore
  }
  return 'free';
}

function stageToBucket(stage: ScreenStage): number {
  switch (stage) {
    case 'flow':
      return 0;
    case 'create':
      return 1;
    case 'browse':
      return 2;
    case 'distract':
      return 3;
    default:
      return 1;
  }
}

export function AppToyboxFooter({
  apps,
  totalMs,
  periodLabel,
  resetKey,
  onSelectApp,
}: {
  apps: readonly ToyboxAppItem[];
  totalMs: number;
  periodLabel: string;
  /** 周期或日期切换键，变更时触发新一轮轻落 */
  resetKey: string;
  onSelectApp?: (appId: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');

  const [mode, setMode] = useState<ToyboxMode>(loadToyboxMode);
  const [canvasSize, setCanvasSize] = useState<{ w: number; h: number }>({ w: 960, h: 340 });
  const [ready, setReady] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [grabbedId, setGrabbedId] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const tileElsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const worldRef = useRef<ToyboxWorld | null>(null);
  const rafRef = useRef<number>(0);
  const lastTsRef = useRef<number>(0);
  const builtSigRef = useRef<string | null>(null);
  const armedRef = useRef<boolean>(true);
  const lastTossAtRef = useRef<number>(0);
  const isVisibleRef = useRef<boolean>(false);
  const pointerDownRef = useRef<{
    id: string;
    appId: number;
    clientX: number;
    clientY: number;
    time: number;
    moved: boolean;
  } | null>(null);
  const lastPointerTsRef = useRef<number>(0);

  // 去重、按时长降序并收敛上限（保留视觉张力与 120Hz 流畅度）
  const normalizedApps = useMemo(() => {
    const map = new Map<string, ToyboxAppItem>();
    for (const a of apps) {
      if (a.durationMs <= 0) continue;
      const key = a.appId > 0 ? `app-${a.appId}` : `name-${a.name}`;
      const prev = map.get(key);
      if (!prev) {
        map.set(key, { ...a });
      } else {
        prev.durationMs += a.durationMs;
        if (!prev.iconRelPath && a.iconRelPath) prev.iconRelPath = a.iconRelPath;
      }
    }
    return Array.from(map.entries())
      .map(([key, item]) => ({ key, ...item }))
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, 36);
  }, [apps]);

  const bucketTotals = useMemo(() => {
    const sums = [0, 0, 0, 0];
    for (const item of normalizedApps) {
      const idx = stageToBucket(item.stage);
      sums[idx] = (sums[idx] ?? 0) + item.durationMs;
    }
    return sums;
  }, [normalizedApps]);

  const sizes = useMemo(
    () =>
      computeToyboxSizes(
        normalizedApps.map((a) => a.durationMs),
        canvasSize.w,
        canvasSize.h,
      ),
    [normalizedApps, canvasSize.w, canvasSize.h],
  );

  const itemsWithSize = useMemo(
    () =>
      normalizedApps.map((item, idx) => ({
        ...item,
        size: sizes[idx] ?? 42,
        bucket: stageToBucket(item.stage),
      })),
    [normalizedApps, sizes],
  );

  const itemsSig = useMemo(
    () => `${resetKey}:${itemsWithSize.map((it) => `${it.key}@${it.size}`).join(',')}`,
    [resetKey, itemsWithSize],
  );

  // 将当前全部刚体姿态一次性刷到 DOM transform（零 React 重渲染）
  const paintBodies = useCallback(() => {
    const world = worldRef.current;
    if (!world) return;
    for (const b of world.bodies) {
      const el = tileElsRef.current.get(b.id);
      if (!el) continue;
      const tx = b.x - b.half;
      const ty = b.y - b.half;
      el.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) rotate(${b.angle.toFixed(4)}rad)`;
    }
  }, []);

  const stopLoop = useCallback(() => {
    if (rafRef.current !== 0) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
  }, []);

  const startLoop = useCallback(() => {
    if (rafRef.current !== 0 || prefersReducedMotion()) return;
    const world = worldRef.current;
    if (!world || world.sleeping) return;
    lastTsRef.current = performance.now();
    const tick = (now: number) => {
      const dt = (now - lastTsRef.current) / 1000;
      lastTsRef.current = now;
      const w = worldRef.current;
      if (!w) {
        rafRef.current = 0;
        return;
      }
      const alive = w.step(dt);
      paintBodies();
      if (alive) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        rafRef.current = 0;
      }
    };
    rafRef.current = requestAnimationFrame(tick);
  }, [paintBodies]);

  // 监听容器真实宽高（响应窗口缩放、侧栏收折）
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 40 && rect.height > 40) {
        const w = Math.round(rect.width);
        const h = Math.round(rect.height);
        setCanvasSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
        if (worldRef.current) {
          worldRef.current.resize(w, h);
          paintBodies();
          if (isVisibleRef.current) {
            startLoop();
          } else {
            worldRef.current.sleeping = true;
          }
        }
      }
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [paintBodies, startLoop]);

  /** 触发一次从底边自然升起再散落的涟漪动效（带防抖与拖拽互斥守护）。 */
  const triggerScrollWave = useCallback(() => {
    if (prefersReducedMotion()) return;
    if (pointerDownRef.current) return;
    const world = worldRef.current;
    if (!world || world.bodies.length === 0) return;
    const now = performance.now();
    if (now - lastTossAtRef.current < 650) return;
    lastTossAtRef.current = now;
    armedRef.current = false;
    world.tossWave();
    startLoop();
  }, [startLoop]);

  // 首帧及数据/周期变更时先在底边齐整贴地就位（绝不凭空出现在空中）；若当前就在底部则自然起跳散落
  useLayoutEffect(() => {
    if (itemsWithSize.length === 0) return;
    if (builtSigRef.current === itemsSig && worldRef.current) return;
    builtSigRef.current = itemsSig;

    const world = worldRef.current ?? new ToyboxWorld(canvasSize.w, canvasSize.h, mode);
    world.width = Math.max(200, canvasSize.w);
    world.height = Math.max(120, canvasSize.h);
    world.mode = mode;
    worldRef.current = world;

    world.resetBodies(
      itemsWithSize.map((it) => ({ id: it.key, size: it.size, bucket: it.bucket })),
      true,
    );
    paintBodies();
    setReady(true);

    if (isVisibleRef.current && !prefersReducedMotion()) {
      armedRef.current = true;
      lastTossAtRef.current = 0;
      triggerScrollWave();
    } else {
      armedRef.current = true;
    }
  }, [itemsSig, itemsWithSize, canvasSize.w, canvasSize.h, mode, paintBodies, triggerScrollWave]);

  // 每次滚动到底部都触发一次自然升起散落（IntersectionObserver + 滚动容器触底双轨武装）
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;

    const scrollParent = el.closest('.st-scroll') as HTMLElement | null;

    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const ratio = entry.intersectionRatio;
            if (ratio < 0.08) {
              isVisibleRef.current = false;
              armedRef.current = true;
            } else if (entry.isIntersecting && ratio >= 0.42) {
              isVisibleRef.current = true;
              if (armedRef.current) {
                triggerScrollWave();
              }
            }
          }
        },
        { root: scrollParent, threshold: [0, 0.08, 0.42, 0.85] },
      );
      io.observe(el);
    }

    const onScroll = () => {
      if (!scrollParent) return;
      const distToBottom =
        scrollParent.scrollHeight - scrollParent.scrollTop - scrollParent.clientHeight;
      if (distToBottom > 140) {
        armedRef.current = true;
      } else if (distToBottom <= 28 && armedRef.current) {
        isVisibleRef.current = true;
        triggerScrollWave();
      }
    };

    scrollParent?.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      io?.disconnect();
      scrollParent?.removeEventListener('scroll', onScroll);
    };
  }, [triggerScrollWave]);

  // 卸载清理 rAF
  useEffect(() => () => stopLoop(), [stopLoop]);

  const toggleMode = () => {
    const next: ToyboxMode = mode === 'free' ? 'buckets' : 'free';
    setMode(next);
    try {
      localStorage.setItem(MODE_STORAGE_KEY, next);
    } catch {
      // ignore
    }
    const world = worldRef.current;
    if (!world) return;
    if (prefersReducedMotion()) {
      world.mode = next;
      world.resetBodies(
        itemsWithSize.map((it) => ({ id: it.key, size: it.size, bucket: it.bucket })),
        true,
      );
      paintBodies();
      return;
    }
    world.setMode(next);
    startLoop();
  };

  const handleShake = () => {
    const world = worldRef.current;
    if (!world || prefersReducedMotion()) return;
    world.shake();
    startLoop();
  };

  const toLocal = (clientX: number, clientY: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: clientX - rect.left, y: clientY - rect.top };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const world = worldRef.current;
    if (!world) return;
    const { x, y } = toLocal(e.clientX, e.clientY);
    const hit = world.hitTest(x, y);
    if (!hit) return;

    const meta = itemsWithSize.find((it) => it.key === hit.id);
    if (!meta) return;

    pointerDownRef.current = {
      id: hit.id,
      appId: meta.appId,
      clientX: e.clientX,
      clientY: e.clientY,
      time: performance.now(),
      moved: false,
    };
    lastPointerTsRef.current = performance.now();
    setActiveId(hit.id);

    if (!prefersReducedMotion()) {
      world.grab(hit.id, x, y);
      setGrabbedId(hit.id);
      startLoop();
    }
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const world = worldRef.current;
    if (!world) return;
    const { x, y } = toLocal(e.clientX, e.clientY);
    const down = pointerDownRef.current;

    if (down) {
      if (!down.moved && Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) > 5) {
        down.moved = true;
      }
      const now = performance.now();
      const dt = (now - lastPointerTsRef.current) / 1000;
      lastPointerTsRef.current = now;
      if (!prefersReducedMotion()) {
        world.movePointer(x, y, dt);
        startLoop();
      }
      return;
    }

    // 非拖拽态轻探测悬停积木（仅切换命中对象时才更新状态，零冗余重渲染）
    const hit = world.hitTest(x, y);
    const nextId = hit?.id ?? null;
    setActiveId((prev) => (prev === nextId ? prev : nextId));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const down = pointerDownRef.current;
    pointerDownRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    const world = worldRef.current;
    if (world && world.grabbedId) {
      world.release();
      startLoop();
    }
    setGrabbedId(null);

    if (down && !down.moved && performance.now() - down.time < 340 && down.appId > 0) {
      onSelectApp?.(down.appId);
    }
  };

  const handlePointerLeave = () => {
    if (!pointerDownRef.current) {
      setActiveId(null);
    }
  };

  if (itemsWithSize.length === 0) return null;

  const activeItem = activeId ? itemsWithSize.find((it) => it.key === activeId) ?? null : null;
  const activeSharePct =
    activeItem && totalMs > 0 ? Math.max(1, Math.round((activeItem.durationMs / totalMs) * 100)) : 0;

  return (
    <footer
      className="st-toybox-footer"
      aria-label={isZh ? '应用时长积木池' : 'App activity sandbox'}
    >
      <div
        ref={stageRef}
        className={`st-toybox-stage${grabbedId ? ' is-grabbing' : activeId ? ' is-hovering' : ''}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={handlePointerLeave}
      >
        {/* 顶部轻浮信息条（左侧原地动态读数，右侧极简切换按钮） */}
        <div className="st-toybox-hud">
          <div className="st-toybox-readout cn-numeric">
            {activeItem ? (
              <>
                <span
                  className="st-legend-dot"
                  style={{ background: stageColorVar(activeItem.stage), width: 7, height: 7 }}
                />
                <strong className="st-sensitive">{activeItem.name}</strong>
                <span className="st-toybox-readout__sep">·</span>
                <span>{formatDuration(activeItem.durationMs)}</span>
                <span className="st-toybox-readout__muted">{activeSharePct}%</span>
                <span className="st-toybox-readout__sep">·</span>
                <span className="st-toybox-readout__muted">
                  {t(`screenTime.stagesShort.${activeItem.stage}`)}
                </span>
              </>
            ) : (
              <>
                <span className="st-toybox-readout__muted">
                  {isZh
                    ? `${periodLabel} ${itemsWithSize.length} 个应用`
                    : `${itemsWithSize.length} apps · ${periodLabel}`}
                </span>
                {totalMs > 0 && (
                  <>
                    <span className="st-toybox-readout__sep">·</span>
                    <strong>{formatDuration(totalMs)}</strong>
                  </>
                )}
              </>
            )}
          </div>

          <div
            className="st-toybox-controls"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className={`st-toybox-btn${mode === 'buckets' ? ' is-active' : ''}`}
              aria-pressed={mode === 'buckets'}
              data-tip={isZh ? '按专注分期分槽堆叠' : 'Group by focus stage'}
              onClick={toggleMode}
            >
              {mode === 'buckets' ? (
                <Columns4 size={12.5} strokeWidth={1.6} />
              ) : (
                <Layers size={12.5} strokeWidth={1.6} />
              )}
              <span>{mode === 'buckets' ? (isZh ? '分期槽' : 'By Stage') : isZh ? '自由堆' : 'Free Pile'}</span>
            </button>

            <button
              type="button"
              className="st-toybox-btn"
              data-tip={isZh ? '摇一摇重新散落' : 'Shake & scatter'}
              aria-label={isZh ? '摇一摇重新散落' : 'Shake & scatter'}
              onClick={handleShake}
            >
              <Shuffle size={12.5} strokeWidth={1.6} />
            </button>
          </div>
        </div>

        {/* 按分期 4 槽透明隔板与轻标注 */}
        <div className={`st-toybox-buckets${mode === 'buckets' ? ' is-on' : ''}`} aria-hidden="true">
          {STAGE_BUCKETS.map((sg, idx) => (
            <div key={sg} className="st-toybox-bucket">
              <div className="st-toybox-bucket__head cn-numeric">
                <span className="st-legend-dot" style={{ background: stageColorVar(sg) }} />
                <span>{t(`screenTime.stagesShort.${sg}`)}</span>
                {(bucketTotals[idx] ?? 0) > 0 && (
                  <span className="st-toybox-bucket__dur">{formatDuration(bucketTotals[idx] ?? 0)}</span>
                )}
              </div>
            </div>
          ))}
        </div>

        {/* 高清 DOM 圆角方形应用积木（transform 纯合成直驱） */}
        <div className={`st-toybox-layer${ready ? ' is-ready' : ''}`} aria-hidden="true">
          {itemsWithSize.map((item) => {
            const iconSrc = assetUrl(item.iconRelPath);
            const fallbackBg = item.dominantColor || fallbackColorForName(item.name);
            const isGrab = grabbedId === item.key;
            const isHot = activeId === item.key;
            return (
              <div
                key={item.key}
                ref={(el) => {
                  if (el) tileElsRef.current.set(item.key, el);
                  else tileElsRef.current.delete(item.key);
                }}
                className={`st-toybox-tile${iconSrc ? ' has-icon' : ''}${isHot ? ' is-hot' : ''}${isGrab ? ' is-grabbed' : ''}`}
                style={{
                  width: item.size,
                  height: item.size,
                  background: iconSrc ? undefined : fallbackBg,
                }}
              >
                {iconSrc ? (
                  <img
                    src={iconSrc}
                    alt=""
                    draggable={false}
                    decoding="async"
                    className="st-toybox-tile__img st-sensitive"
                  />
                ) : (
                  <span
                    className="st-toybox-tile__glyph st-sensitive"
                    style={{ fontSize: Math.max(13, Math.round(item.size * 0.42)) }}
                  >
                    {item.name.slice(0, 1).toUpperCase()}
                  </span>
                )}
                <span
                  className="st-toybox-tile__dot"
                  style={{ background: stageColorVar(item.stage) }}
                />
              </div>
            );
          })}
        </div>
      </div>
    </footer>
  );
}
