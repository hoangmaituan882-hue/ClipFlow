// ClipFlow 全站通用「视觉记忆召回（MemoryRecallStage）」动效组件：
// - Beat 1（scanning）：12–18 格本机真实缩略图模糊海选池（吸收检索耗时，替代枯燥转圈）
// - Beat 2（locking）：命中目标以非均匀波浪亮起强调色锁框 + 计数徽标，其余背景帧同步降亮压暗
// - Beat 3（gathering）：真实坐标 GPU FLIP（Web Animations API `transform` + `opacity`），将散落各处的命中帧直接聚拢排成一行精选卡
// - Beat 4（settled）：结论标题 + 分母对比（「4 / 12,480 帧」）+ 底部原地行动胶囊 & 完成撤销条
//
// 适用范围：屏幕时间「问记忆」、灵动岛顶部「随手找记忆」、AI 助手证据召回、剪贴板/图库 AI 找图。

import './memory-recall-stage.css';

import { Check, ExternalLink, Star, type LucideIcon } from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { useTranslation } from 'react-i18next';

import { prefersReducedMotion } from '@/lib/fluidSpring';

import {
  buildScanMosaic,
  computeFlipDelta,
  formatRecallSubtitle,
  type MemoryRecallItem,
  type MemoryRecallPhase,
} from './memoryRecallModel';

export type { MemoryRecallItem, MemoryRecallPhase };

export interface MemoryRecallAction {
  id: string;
  label: string;
  icon?: LucideIcon;
  primary?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

export interface MemoryRecallStatusBanner {
  message: string;
  meta?: string;
  undoLabel?: string;
  onUndo?: () => void;
}

export interface MemoryRecallStageProps {
  /** 本次召回唯一键（每次新提问递增或变化，用于可打断地重启编排） */
  runKey: string;
  /** 是否仍在检索中 */
  loading: boolean;
  /** 命中的目标图片/画面列表 */
  items: readonly MemoryRecallItem[];
  /** 背景海选池（真实近期缩略图，可空） */
  ambientItems?: readonly MemoryRecallItem[];
  /** 匹配总数（默认 items.length） */
  totalMatchedCount?: number;
  /** 本机总库规模分母（如 12480，用于展示「4 / 12,480 帧」） */
  totalCorpusCount?: number;
  /** 语料单位（默认 帧 / frames） */
  corpusUnitZh?: string;
  corpusUnitEn?: string;
  /** 检索中提示文案 */
  scanningLabel?: string;
  /** 自定义结论主标题（未传时自动生成「找到 N 帧相关画面」） */
  headline?: string;
  /** 自定义副标题（未传时自动组合来源 + 分母） */
  subtitle?: string;
  /** 右上角直达原处按钮（如「在时间线查看」） */
  openOriginalLabel?: string;
  onOpenOriginal?: () => void;
  /** 点击任意命中卡片回调 */
  onSelectItem?: (item: MemoryRecallItem, index: number) => void;
  /** 底部原地快捷行动栏 */
  actions?: readonly MemoryRecallAction[];
  /** 原地完成反馈条（替代弹窗打断，支持 Undo） */
  statusBanner?: MemoryRecallStatusBanner | null;
  /** 紧凑模式（灵动岛 / AI 助手内嵌）或标准模式（问记忆弹窗） */
  size?: 'sm' | 'md';
  /** 表面主题：auto 跟随 ClipFlow 全局深浅色；dark 适配灵动岛暗色玻璃 */
  surface?: 'auto' | 'dark';
  /** 精选横排最大展示数（默认 4） */
  maxHero?: number;
  /** 是否跳过入场编排直接静息（用于历史对话消息与高频列表） */
  skipIntro?: boolean;
  /** 图像是否受防窥模糊控制（附加 `.st-sensitive`） */
  sensitive?: boolean;
  /** 未命中时的提示文案 */
  emptyMessage?: string;
}

const FLIP_STAGGER_MS = [0, 26, 44, 56, 66, 74] as const;

export function MemoryRecallStage({
  runKey,
  loading,
  items,
  ambientItems = [],
  totalMatchedCount,
  totalCorpusCount,
  corpusUnitZh = '帧',
  corpusUnitEn = 'frames',
  scanningLabel,
  headline,
  subtitle,
  openOriginalLabel,
  onOpenOriginal,
  onSelectItem,
  actions,
  statusBanner,
  size = 'md',
  surface = 'auto',
  maxHero = 4,
  skipIntro = false,
  sensitive = true,
  emptyMessage,
}: MemoryRecallStageProps) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');

  const cols = size === 'sm' ? 4 : 6;
  const rows = size === 'sm' ? 3 : 3;

  const [phase, setPhase] = useState<MemoryRecallPhase>(() => {
    if (skipIntro || prefersReducedMotion()) return loading ? 'scanning' : 'settled';
    return 'scanning';
  });
  const [lockedVisibleCount, setLockedVisibleCount] = useState(0);

  const mosaicTileRefs = useRef<Map<string, HTMLElement>>(new Map());
  const heroCardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const capturedRectsRef = useRef<Map<string, DOMRect>>(new Map());
  const activeAnimsRef = useRef<Animation[]>([]);
  const scanStartedAtRef = useRef<number>(Date.now());
  const prevRunKeyRef = useRef<string>(runKey);

  const mosaic = useMemo(
    () =>
      buildScanMosaic({
        matched: items,
        ambient: ambientItems,
        cols,
        rows,
        maxHero,
        seed: runKey,
        loading,
      }),
    [ambientItems, cols, items, loading, maxHero, rows, runKey],
  );

  const cancelAnims = () => {
    for (const anim of activeAnimsRef.current) {
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
    activeAnimsRef.current = [];
  };

  // 新一轮提问或 runKey 变更：可打断地清空旧动画并重置回 Beat 1
  useEffect(() => {
    if (prevRunKeyRef.current === runKey) return;
    prevRunKeyRef.current = runKey;
    cancelAnims();
    capturedRectsRef.current.clear();
    scanStartedAtRef.current = Date.now();
    setLockedVisibleCount(0);
    if (skipIntro || prefersReducedMotion()) {
      setPhase(loading ? 'scanning' : 'settled');
    } else {
      setPhase('scanning');
    }
  }, [loading, runKey, skipIntro]);

  useEffect(() => () => cancelAnims(), []);

  // 主编排状态机：scanning → locking → gathering → settled
  useEffect(() => {
    if (skipIntro || prefersReducedMotion()) {
      setPhase(loading ? 'scanning' : 'settled');
      return undefined;
    }

    if (loading) {
      setPhase('scanning');
      setLockedVisibleCount(0);
      return undefined;
    }

    if (mosaic.heroItems.length === 0) {
      setPhase('settled');
      return undefined;
    }

    // 如果本来没有可展示的背景差异帧（总图库就等于命中帧），跳过漫长海选直接柔和呈现
    if (mosaic.tiles.length <= mosaic.heroItems.length) {
      setPhase('settled');
      return undefined;
    }

    const timers: number[] = [];

    if (phase === 'scanning') {
      // 保证模糊记忆海至少有短暂清晰的视觉停留（约 220ms），避免本地秒搜闪屏
      const elapsed = Date.now() - scanStartedAtRef.current;
      const waitMs = Math.max(80, 240 - elapsed);
      const t = window.setTimeout(() => {
        setPhase('locking');
      }, waitMs);
      timers.push(t);
    } else if (phase === 'locking') {
      // 计数徽标随非均匀锁框节奏逐个跃升（1 → 2 → 3 → 4）
      const matchedTiles = mosaic.tiles.filter((tile) => tile.matched);
      matchedTiles.forEach((tile, idx) => {
        const t = window.setTimeout(() => {
          setLockedVisibleCount(idx + 1);
        }, tile.lockDelayMs);
        timers.push(t);
      });

      const gatherDelay = size === 'sm' ? 360 : 410;
      const tGather = window.setTimeout(() => {
        // 切换 DOM 前同步采集每个命中格子的精确屏幕矩形（FLIP First）
        const rects = new Map<string, DOMRect>();
        for (const hero of mosaic.heroItems) {
          const el = mosaicTileRefs.current.get(hero.id);
          if (el) rects.set(hero.id, el.getBoundingClientRect());
        }
        capturedRectsRef.current = rects;
        setPhase('gathering');
      }, gatherDelay);
      timers.push(tGather);
    } else if (phase === 'gathering') {
      const tSettle = window.setTimeout(() => {
        setPhase('settled');
      }, 420);
      timers.push(tSettle);
    }

    return () => {
      for (const id of timers) window.clearTimeout(id);
    };
  }, [loading, mosaic.heroItems, mosaic.tiles, phase, size, skipIntro]);

  // Beat 3 GPU FLIP 聚拢飞行（Last → Invert → Play，纯合成层 transform/opacity）
  useLayoutEffect(() => {
    if (phase !== 'gathering' || prefersReducedMotion()) return;
    cancelAnims();
    const fromRects = capturedRectsRef.current;
    if (fromRects.size === 0) return;

    const anims: Animation[] = [];
    mosaic.heroItems.forEach((item, rank) => {
      const el = heroCardRefs.current.get(item.id);
      const fromRect = fromRects.get(item.id);
      if (!el || !fromRect || typeof el.animate !== 'function') return;
      const toRect = el.getBoundingClientRect();
      const delta = computeFlipDelta(fromRect, toRect);
      const delay = FLIP_STAGGER_MS[Math.min(rank, FLIP_STAGGER_MS.length - 1)] ?? 0;
      const anim = el.animate(
        [
          {
            transform: `translate3d(${delta.dx}px, ${delta.dy}px, 0) scale(${delta.sx}, ${delta.sy})`,
            opacity: 0.92,
          },
          {
            transform: 'translate3d(0, 0, 0) scale(1, 1)',
            opacity: 1,
          },
        ],
        {
          duration: 360,
          delay,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'backwards',
        },
      );
      anims.push(anim);
    });
    activeAnimsRef.current = anims;
    capturedRectsRef.current.clear();
  }, [mosaic.heroItems, phase]);

  const effectiveMatchedTotal = totalMatchedCount ?? items.length;
  const resolvedHeadline =
    headline ??
    (isZh
      ? `找到 ${effectiveMatchedTotal} 帧相关画面`
      : `Found ${effectiveMatchedTotal} matching ${effectiveMatchedTotal === 1 ? 'frame' : 'frames'}`);

  const resolvedSubtitle =
    subtitle ??
    formatRecallSubtitle({
      items: mosaic.heroItems,
      totalMatchedCount: effectiveMatchedTotal,
      totalCorpusCount,
      corpusUnitZh,
      corpusUnitEn,
      isZh,
    });

  const scanText =
    scanningLabel ??
    (totalCorpusCount && totalCorpusCount > 0
      ? isZh
        ? `正在翻查 ${totalCorpusCount.toLocaleString()} ${corpusUnitZh}记忆…`
        : `Scanning ${totalCorpusCount.toLocaleString()} ${corpusUnitEn}…`
      : isZh
        ? '正在检索本机视觉记忆…'
        : 'Scanning local visual memory…');

  const isMosaicVisible = phase === 'scanning' || phase === 'locking';
  const heroCols = Math.max(1, Math.min(mosaic.heroItems.length, size === 'sm' ? 4 : 4));

  return (
    <div className="mrs-root" data-size={size} data-surface={surface} data-phase={phase}>
      {isMosaicVisible ? (
        <div className="mrs-scan-stage">
          <div className="mrs-scan-status">
            <span className="mrs-scan-status__left">
              <i className="mrs-scan-pulse" aria-hidden="true" />
              <span className="cn-truncate">
                {phase === 'locking'
                  ? isZh
                    ? '正在锁定目标画面…'
                    : 'Locking onto matching frames…'
                  : scanText}
              </span>
            </span>
            {phase === 'locking' && lockedVisibleCount > 0 && (
              <span className="mrs-match-pill cn-numeric">
                {isZh ? `命中 ${lockedVisibleCount} 帧` : `${lockedVisibleCount} matched`}
              </span>
            )}
          </div>

          <div
            className={`mrs-mosaic${phase === 'scanning' ? ' is-scanning' : ' is-locking'}`}
            style={{ '--mrs-cols': mosaic.effectiveCols } as CSSProperties}
          >
            {mosaic.tiles.map((tile) => {
              const cls = `mrs-mosaic-tile${tile.matched ? ' is-matched' : ' is-ambient'}`;
              const tileStyle = tile.matched
                ? ({ '--mrs-lock-delay': `${tile.lockDelayMs}ms` } as CSSProperties)
                : undefined;

              if (tile.matched && tile.item) {
                const matchedItem = tile.item;
                return (
                  <button
                    key={tile.key}
                    ref={(el) => {
                      if (el) mosaicTileRefs.current.set(matchedItem.id, el);
                      else mosaicTileRefs.current.delete(matchedItem.id);
                    }}
                    type="button"
                    className={cls}
                    style={tileStyle}
                    aria-label={`${matchedItem.title} ${matchedItem.timeLabel ?? ''}`.trim()}
                    onClick={() => onSelectItem?.(matchedItem, tile.matchRank)}
                  >
                    {matchedItem.thumbUrl ? (
                      <img
                        src={matchedItem.thumbUrl}
                        alt=""
                        decoding="async"
                        className={sensitive ? 'st-sensitive' : undefined}
                      />
                    ) : (
                      <div className="mrs-mosaic-tile__shimmer" />
                    )}
                    <span className="mrs-mosaic-tile__ring" aria-hidden="true" />
                    <span className="mrs-mosaic-tile__badge cn-numeric" aria-hidden="true">
                      {tile.matchRank + 1}
                    </span>
                  </button>
                );
              }

              return (
                <div key={tile.key} className={cls} aria-hidden="true">
                  {tile.item?.thumbUrl ? (
                    <img
                      src={tile.item.thumbUrl}
                      alt=""
                      decoding="async"
                      className={sensitive ? 'st-sensitive' : undefined}
                    />
                  ) : (
                    <div className="mrs-mosaic-tile__shimmer" />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : mosaic.heroItems.length === 0 ? (
        <div className="mrs-empty">
          {emptyMessage ??
            (totalCorpusCount && totalCorpusCount > 0
              ? isZh
                ? `在 ${totalCorpusCount.toLocaleString()} ${corpusUnitZh}记忆中未找到直接匹配，换个简短关键词试试。`
                : `No direct match across ${totalCorpusCount.toLocaleString()} ${corpusUnitEn}. Try a shorter keyword.`
              : isZh
                ? '暂无匹配的视觉记忆画面。'
                : 'No matching visual memories found.')}
        </div>
      ) : (
        <>
          <div className={`mrs-settled-head${phase === 'gathering' ? ' is-entering' : ''}`}>
            <div className="mrs-settled-title">
              <strong className="cn-truncate">{resolvedHeadline}</strong>
              {resolvedSubtitle && <span className="cn-truncate cn-numeric">{resolvedSubtitle}</span>}
            </div>
            {onOpenOriginal && (
              <button type="button" className="mrs-open-btn" onClick={onOpenOriginal}>
                <ExternalLink size={11.5} strokeWidth={1.8} />
                <span>{openOriginalLabel ?? (isZh ? '在时间线查看' : 'Open Timeline')}</span>
              </button>
            )}
          </div>

          <div
            className="mrs-hero-row"
            style={{ '--mrs-hero-cols': heroCols } as CSSProperties}
          >
            {mosaic.heroItems.map((item, idx) => (
              <button
                key={item.id}
                ref={(el) => {
                  if (el) heroCardRefs.current.set(item.id, el);
                  else heroCardRefs.current.delete(item.id);
                }}
                type="button"
                className="mrs-hero-card"
                aria-label={`${item.title} ${item.timeLabel ?? ''}`.trim()}
                onClick={() => onSelectItem?.(item, idx)}
              >
                <div className="mrs-hero-card__media">
                  {item.thumbUrl ? (
                    <img
                      src={item.thumbUrl}
                      alt=""
                      decoding="async"
                      className={sensitive ? 'st-sensitive' : undefined}
                    />
                  ) : (
                    <div className="mrs-mosaic-tile__shimmer" />
                  )}
                  {item.starred && (
                    <span className="mrs-hero-card__star" aria-hidden="true">
                      <Star size={10} fill="currentColor" />
                    </span>
                  )}
                  <div className="mrs-hero-card__cap">
                    <strong className={sensitive ? 'st-sensitive' : undefined}>{item.title}</strong>
                    {item.timeLabel && <span className="cn-numeric">{item.timeLabel}</span>}
                  </div>
                </div>
              </button>
            ))}
          </div>

          {statusBanner ? (
            <div className="mrs-banner" role="status">
              <div className="mrs-banner__left">
                <span className="mrs-banner__check" aria-hidden="true">
                  <Check size={11} strokeWidth={2.8} />
                </span>
                <div className="mrs-banner__txt">
                  <strong className="cn-truncate">{statusBanner.message}</strong>
                  {statusBanner.meta && <span className="cn-truncate">{statusBanner.meta}</span>}
                </div>
              </div>
              {statusBanner.onUndo && (
                <button type="button" className="mrs-banner__undo" onClick={statusBanner.onUndo}>
                  {statusBanner.undoLabel ?? (isZh ? '撤销' : 'Undo')}
                </button>
              )}
            </div>
          ) : (
            actions &&
            actions.length > 0 && (
              <div className={`mrs-actions${phase === 'gathering' ? ' is-entering' : ''}`}>
                {actions.map((act) => {
                  const IconComp = act.icon;
                  return (
                    <button
                      key={act.id}
                      type="button"
                      disabled={act.disabled}
                      className={`mrs-act-btn${act.primary ? ' is-primary' : ''}`}
                      onClick={act.onClick}
                    >
                      {IconComp && <IconComp size={12} strokeWidth={1.85} />}
                      <span>{act.label}</span>
                    </button>
                  );
                })}
              </div>
            )
          )}
        </>
      )}
    </div>
  );
}
