// 1:1 复刻 yabbistir 400pt 玻璃侧边预览窗（PreviewView.swift）：
// 固定透明垂直通道 + 丝滑卡片高度/位置形变（240ms cubic-bezier(0.32, 0.72, 0, 1)，与原生 Windows Acrylic 背板同频过渡）
// + keepPreviousData 零闪烁切换 + 鼠标移入滚动与划词复制（动态区域裁剪透明区保持穿透）+ 生成器命令专属预览。

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import clsx from 'clsx';
import { Smartphone } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { broadcast, type YabPeekPayload } from '@/lib/events';
import { clipboard, system } from '@/lib/ipc';
import { assetUrl } from '@/lib/platform';
import { useSettings } from '@/lib/settings';

import { isGifItem } from '../ClipCard';
import { OtpBody } from '../OtpBody';
import {
  classifyItem,
  colorHslParts,
  decodeBase64,
  extractHost,
  formatHex,
  highlightCode,
  letterTileForHost,
  parseColor,
  yabCategoryDotColor,
} from './yabTransforms';
import { prefersReducedMotion, useSpring2D, type SpringConfig } from './yabSpring';
import './yabbistir.css';

const PREVIEW_W = 400;
const CONTENT_W = PREVIEW_W - 36; // 左右各 18px 内边距
const MIN_CARD_H = 136;
const MAX_CARD_H = 560;
const ENTER_MS = 180;
const MORPH_MS = 240;
/** 临界阻尼卡片弹簧：与原生 Windows Acrylic 背板单调同频过渡，避免高度过冲回弹引起画面抽搐 */
const PREVIEW_SPRING_CARD: SpringConfig = {
  response: 0.24,
  dampingFraction: 1.0,
  precision: 0.25,
  velocityPrecision: 1.5,
};

function formatBytes(bytes: number | null | undefined): string | null {
  if (!bytes || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function YabPreviewView({ state }: { state: YabPeekPayload }) {
  const { id, command, showsHints, anchorY, laneHeight, side, pad } = state;
  const { t, i18n } = useTranslation();
  const settings = useSettings();
  const blur = !!settings?.clipboard.panelBlur;
  const still = settings?.clipboard.panelAnimation === false;
  const dark = document.documentElement.dataset.theme === 'dark';

  const scrollRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const hintsRef = useRef<HTMLDivElement>(null);
  const moverRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  const [cardLayout, setCardLayout] = useState<{ top: number; height: number; scrollable: boolean } | null>(null);
  const [entered, setEntered] = useState(false);
  const [morphReady, setMorphReady] = useState(false);
  const [springAnimate, setSpringAnimate] = useState(false);

  const didEnterRef = useRef(false);
  const isHoveredRef = useRef(false);
  const prevSideRef = useRef(side);
  const prevLayoutRef = useRef<{ top: number; height: number } | null>(null);
  const lastBackdropRef = useRef<string | null>(null);
  const regionTimerRef = useRef<number | undefined>(undefined);
  const enterRaf1Ref = useRef<number>(0);
  const enterRaf2Ref = useRef<number>(0);

  const detailQ = useQuery({
    queryKey: ['clip-peek', id],
    queryFn: () => clipboard.get(id!),
    enabled: id !== null && !command,
    staleTime: 60_000,
    placeholderData: keepPreviousData,
  });
  const groupsQ = useQuery({
    queryKey: ['clip-groups'],
    queryFn: clipboard.groups,
    staleTime: 30_000,
  });

  const d = !command && id !== null ? detailQ.data : undefined;
  const rawText = d?.contentText ?? d?.preview ?? '';
  const kind = useMemo(() => (d ? classifyItem(d, rawText) : 'text'), [d, rawText]);
  const decodedBase64 = useMemo(() => (kind === 'text' && rawText.trim().length >= 8 ? decodeBase64(rawText) : null), [kind, rawText]);
  const codeTokens = useMemo(() => (kind === 'code' ? highlightCode(rawText.slice(0, 6000)) : []), [kind, rawText]);

  const groupIndex = d?.groupId != null ? (groupsQ.data ?? []).findIndex((g) => g.id === d.groupId) : -1;
  const group = groupIndex >= 0 ? groupsQ.data?.[groupIndex] : undefined;

  const hasContent = !!command || !!d;
  // 切换条目且 detailQ 仍展示上一条 keepPreviousData 占位时，暂不按“旧内容高度 + 新行锚点”做中间布局，避免二次重定位抽搐
  const dataMatched = !!command || (id !== null && d?.id === id);
  const swapKey = command ? `cmd:${command.title}:${command.output}` : d ? `item:${d.id}` : 'empty';

  // 卸载时清理定时器与入场动画帧；仅当指针确实停留在预览窗内时才通知主面板离开，避免误杀新打开的预览
  useEffect(() => {
    return () => {
      window.clearTimeout(regionTimerRef.current);
      cancelAnimationFrame(enterRaf1Ref.current);
      cancelAnimationFrame(enterRaf2Ref.current);
      if (isHoveredRef.current) {
        isHoveredRef.current = false;
        void broadcast('clip-peek-hover', false).catch(() => undefined);
      }
    };
  }, []);

  // 若用户在预览窗内划词后按 Esc，关闭预览并把焦点还给主面板
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        void broadcast('clip-peek-hover', false).catch(() => undefined);
        void clipboard.peekHide().catch(() => undefined);
        void system.takeFocus('clipboard-panel').catch(() => undefined);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // 根据自然内容高度计算卡片目标高度与纵向对齐坐标
  const remeasure = useCallback(() => {
    const m = measureRef.current;
    if (!m) return;
    const bodyH = Math.ceil(m.scrollHeight);
    const hintsH = showsHints && hintsRef.current ? Math.ceil(hintsRef.current.offsetHeight) : 0;
    const maxH = Math.max(MIN_CARD_H, Math.min(Math.floor(laneHeight), MAX_CARD_H));
    const totalH = bodyH + hintsH;
    const scrollable = totalH > maxH;
    const height = Math.round(Math.max(MIN_CARD_H, Math.min(totalH, maxH)));
    const maxTop = Math.max(0, laneHeight - height);
    const top = side === 'above' ? Math.round(maxTop) : Math.round(Math.max(0, Math.min(anchorY, maxTop)));
    setCardLayout((prev) =>
      prev && prev.top === top && prev.height === height && prev.scrollable === scrollable
        ? prev
        : { top, height, scrollable },
    );
  }, [anchorY, laneHeight, showsHints, side]);

  // 每次内容或锚点变更在绘制前同步重算高度与位置，杜绝跳闪
  useLayoutEffect(() => {
    if (!hasContent || !dataMatched) return;
    remeasure();
  }, [hasContent, dataMatched, swapKey, rawText.length, decodedBase64, group?.id, showsHints, anchorY, laneHeight, side, remeasure]);

  // 监听内容尺寸变化（图片解码、OTP 刷新、字体加载等）
  useEffect(() => {
    const m = measureRef.current;
    if (!m || !dataMatched || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => remeasure());
    ro.observe(m);
    return () => ro.disconnect();
  }, [remeasure, hasContent, dataMatched]);

  // 切换条目或命令时把滚动条回顶
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [swapKey]);

  // 首次入场与后续滑过形变：同步原生 Windows Acrylic 毛玻璃背板 + 命中区域裁剪（透明空白区点击穿透）
  useEffect(() => {
    if (!cardLayout) return;
    const reduced = still || (typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const rect = {
      x: pad,
      y: pad + cardLayout.top,
      width: PREVIEW_W,
      height: cardLayout.height,
    };
    const finalRegion = {
      x: 0,
      y: Math.max(0, cardLayout.top),
      width: PREVIEW_W + pad * 2,
      height: cardLayout.height + pad * 2,
    };
    const sig = `${rect.x},${rect.y},${rect.width},${rect.height},${blur}`;

    window.clearTimeout(regionTimerRef.current);

    if (!didEnterRef.current) {
      didEnterRef.current = true;
      prevSideRef.current = side;
      prevLayoutRef.current = cardLayout;
      lastBackdropRef.current = sig;
      void system.setRegion(finalRegion).catch(() => undefined);
      if (blur) {
        void system.backdrop(rect, 0).catch(() => undefined);
      }
      // 注意：入场帧绝不能放在本 effect 的 cleanup 里取消，否则 ResizeObserver / 图片加载在下一毫秒
      // 更新 cardLayout 时会取消 setEntered(true) 与 backdropFade(true)，导致卡片闪一下后永久隐形！
      cancelAnimationFrame(enterRaf1Ref.current);
      cancelAnimationFrame(enterRaf2Ref.current);
      enterRaf1Ref.current = requestAnimationFrame(() => {
        setEntered(true);
        if (blur) {
          void system.backdropFade(true, reduced ? 0 : ENTER_MS).catch(() => undefined);
        }
        enterRaf2Ref.current = requestAnimationFrame(() => {
          setMorphReady(true);
          setSpringAnimate(true);
        });
      });
      return undefined;
    }

    const sideFlipped = prevSideRef.current !== side;
    if (sideFlipped) setSpringAnimate(false);
    else if (morphReady) setSpringAnimate(true);
    const prevL = prevLayoutRef.current;
    prevSideRef.current = side;
    prevLayoutRef.current = cardLayout;

    // 形变期间把窗口命中区域扩至「旧矩形 ∪ 新矩形」，防止 240ms 滑动途中被临时裁掉，结束后再收紧到最终卡片
    if (!reduced && !sideFlipped && prevL && (prevL.top !== cardLayout.top || prevL.height !== cardLayout.height)) {
      const unionTop = Math.max(0, Math.min(prevL.top, cardLayout.top));
      const unionBottom = Math.max(prevL.top + prevL.height, cardLayout.top + cardLayout.height);
      void system
        .setRegion({
          x: 0,
          y: unionTop,
          width: PREVIEW_W + pad * 2,
          height: unionBottom - unionTop + pad * 2,
        })
        .catch(() => undefined);
      regionTimerRef.current = window.setTimeout(() => {
        void system.setRegion(finalRegion).catch(() => undefined);
      }, MORPH_MS + 20);
    } else {
      void system.setRegion(finalRegion).catch(() => undefined);
    }

    if (blur && (lastBackdropRef.current !== sig || sideFlipped)) {
      lastBackdropRef.current = sig;
      void system.backdrop(rect, reduced || sideFlipped ? 0 : MORPH_MS).catch(() => undefined);
      if (sideFlipped) {
        void system.backdropFade(true, 0).catch(() => undefined);
      }
    }
    return undefined;
  }, [cardLayout, blur, still, pad, side, morphReady]);

  // 2D 阻尼弹簧驱动侧边预览卡片的纵向位置与高度：快速滑过不同条目时保留当前速度向量丝滑重定目标
  const springTarget = useMemo(
    () => (cardLayout ? { a: cardLayout.top, b: cardLayout.height } : null),
    [cardLayout],
  );
  useSpring2D(
    springTarget,
    PREVIEW_SPRING_CARD,
    springAnimate && !still && !prefersReducedMotion(),
    (top, height) => {
      if (moverRef.current) moverRef.current.style.transform = `translate3d(0, ${top.toFixed(2)}px, 0)`;
      if (cardRef.current) cardRef.current.style.height = `${Math.round(height)}px`;
    },
  );

  const stageStyle = { '--yab-pad': `${pad}px` } as React.CSSProperties;

  if (!hasContent) {
    return (
      <div
        className={clsx('yab-preview-root', blur && 'yab-preview-root--blur', still && 'yab-preview-root--still')}
        style={stageStyle}
      />
    );
  }

  let body: React.ReactNode;
  const infoRows: { label: string; value: React.ReactNode }[] = [];

  if (command) {
    // 1:1 复刻 yabbistir PreviewView.swift commandBody：大号居中输出块 + 信息表
    body = (
      <div>
        <div className="yab-preview__section-hd yab-preview__section-hd--top">{t('yab.previewOutput')}</div>
        <div className="yab-preview__cmd-out">{command.output}</div>
      </div>
    );
    infoRows.push({ label: t('yab.infoContent'), value: command.title });
    infoRows.push({ label: t('yab.infoSource'), value: command.extensionName });
  } else if (d) {
    if (kind === 'image' || isGifItem(d)) {
      // border-box 扣除左右 2px 边框后精确推算高度，避免解码完成后高度重排或像素级缩放抖动
      const innerW = CONTENT_W - 2;
      const predictedImgH =
        d.width && d.height && d.width > 0 && d.height > 0
          ? Math.max(48, Math.min(260, Math.round((innerW * d.height) / d.width) + 2))
          : undefined;
      body = (
        <img
          className="yab-preview__img"
          style={predictedImgH ? { height: predictedImgH } : undefined}
          src={assetUrl(d.type === 'image' ? d.filePath : (d.thumbPath ?? null))}
          alt=""
          draggable={false}
          onLoad={predictedImgH ? undefined : remeasure}
        />
      );
    } else if (kind === 'color') {
      const rgba = parseColor(rawText) ?? { r: 128, g: 128, b: 128, a: 1 };
      const hex = formatHex(rgba);
      body = (
        <div>
          <div className="yab-preview__swatch" style={{ background: hex }} />
          <div className="yab-preview__contrasts">
            <div className="yab-preview__contrast" style={{ background: '#ffffff', color: hex }}>
              Aa
            </div>
            <div className="yab-preview__contrast" style={{ background: '#111114', color: hex }}>
              Aa
            </div>
          </div>
        </div>
      );
    } else if (kind === 'link') {
      const host = extractHost(rawText);
      const tile = letterTileForHost(host);
      body = (
        <div className="yab-preview__link-card">
          <div
            className="yab-preview__link-hero"
            style={{ background: `linear-gradient(135deg, ${tile.color}, rgb(13, 13, 18))` }}
          >
            {host ?? rawText.trim()}
          </div>
          <div className="yab-preview__link-meta">
            {host && <div className="yab-preview__link-host">{host}</div>}
            <div className="yab-preview__link-url">{rawText.trim()}</div>
          </div>
        </div>
      );
    } else if (kind === 'files') {
      body = (
        <div className="yab-preview__block">
          <div className="yab-preview__text">{d.files.map((f) => f.split(/[\\/]/).pop() || f).join('\n')}</div>
        </div>
      );
    } else if (kind === 'otp') {
      body = (
        <div className="yab-preview__block">
          <OtpBody item={d} variant="detail" />
        </div>
      );
    } else if (kind === 'code') {
      const hidden = Math.max(0, rawText.length - 6000);
      body = (
        <div>
          <div className="yab-preview__block yab-preview__code">
            {codeTokens.map((tok, idx) =>
              tok.kind === 'plain' ? (
                <span key={idx}>{tok.text}</span>
              ) : (
                <span key={idx} className={`yab-tok-${tok.kind}`}>
                  {tok.text}
                </span>
              ),
            )}
          </div>
          {hidden > 0 && <div className="yab-preview__section-hd">… {t('yab.previewHidden', { count: hidden })}</div>}
        </div>
      );
    } else {
      const shown = rawText.slice(0, 4000);
      const hidden = Math.max(0, rawText.length - shown.length);
      body = (
        <div>
          <div className="yab-preview__block yab-preview__text">{shown}</div>
          {hidden > 0 && <div className="yab-preview__section-hd">… {t('yab.previewHidden', { count: hidden })}</div>}
        </div>
      );
    }

    infoRows.push({ label: t('yab.infoContent'), value: t(`yab.kind.${kind}`) });
    if (kind === 'color') {
      const c = parseColor(rawText);
      if (c) {
        const hsl = colorHslParts(c);
        infoRows.push({ label: 'HEX', value: formatHex(c) });
        infoRows.push({ label: 'RGB', value: `${c.r}, ${c.g}, ${c.b}` });
        infoRows.push({ label: 'HSL', value: `${hsl.h}°, ${hsl.s}%, ${hsl.l}%` });
      }
    }
    if (d.sourceApp) {
      infoRows.push({
        label: t('yab.infoApp'),
        value: (
          <>
            {d.sourceIcon && <img className="yab-preview__app-icon" src={assetUrl(d.sourceIcon)} alt="" />}
            <span>{d.sourceApp}</span>
          </>
        ),
      });
    }
    if (d.remote) {
      infoRows.push({
        label: t('yab.infoDevice'),
        value: (
          <>
            <Smartphone size={13} strokeWidth={1.8} />
            <span>{d.deviceKind || t('yab.remoteDevice')}</span>
          </>
        ),
      });
    }
    if (group) {
      infoRows.push({
        label: t('yab.infoCategory'),
        value: (
          <>
            <span
              className="yab-col__dot"
              style={{ background: yabCategoryDotColor(group.color, groupIndex, dark), opacity: 1, filter: 'none' }}
            />
            <span>{group.name}</span>
          </>
        ),
      });
    }
    if (kind === 'image' && d.width && d.height) {
      infoRows.push({ label: t('yab.infoSize'), value: `${d.width} × ${d.height}${formatBytes(d.sizeBytes) ? ` · ${formatBytes(d.sizeBytes)}` : ''}` });
    } else if (kind === 'files') {
      infoRows.push({ label: t('yab.infoLocation'), value: d.files[0] ?? '' });
    } else if (d.charCount || rawText.length) {
      infoRows.push({ label: t('yab.infoChars'), value: String(d.charCount ?? rawText.length) });
    }
    const timeText = new Date(d.lastUsedAt).toLocaleString(i18n.language, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    infoRows.push({ label: t('yab.infoCopied'), value: timeText });
  }

  return (
    <div
      className={clsx(
        'yab-preview-root',
        blur && 'yab-preview-root--blur',
        still && 'yab-preview-root--still',
        morphReady && 'yab-preview-root--morph',
      )}
      style={stageStyle}
      data-side={side}
      data-entered={entered}
      onContextMenu={(e) => {
        if (!window.getSelection()?.toString()) e.preventDefault();
      }}
    >
      <div className="yab-preview-stage">
        <div ref={moverRef} className="yab-preview-mover">
          <div
            ref={cardRef}
            className="yab-preview"
            onMouseEnter={() => {
              isHoveredRef.current = true;
              void broadcast('clip-peek-hover', true).catch(() => undefined);
            }}
            onMouseLeave={() => {
              isHoveredRef.current = false;
              void broadcast('clip-peek-hover', false).catch(() => undefined);
            }}
          >
            <div
              ref={scrollRef}
              className={clsx('yab-preview__scroll', cardLayout?.scrollable && 'yab-preview__scroll--scrollable')}
            >
              <div ref={measureRef} className="yab-preview__measure">
                <div key={swapKey} className="yab-preview__fade">
                  {body}
                  {!command && decodedBase64 && (
                    <>
                      <div className="yab-preview__section-hd">Base64</div>
                      <div className="yab-preview__block yab-preview__code">{decodedBase64.slice(0, 1500)}</div>
                    </>
                  )}
                  <div className="yab-preview__section-hd">{t('yab.infoHeading')}</div>
                  <div>
                    {infoRows.map((row) => (
                      <div key={row.label} className="yab-preview__info-row">
                        <div className="yab-preview__info-label">{row.label}</div>
                        <div className="yab-preview__info-val">{row.value}</div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
            {showsHints && (
              <div ref={hintsRef} className="yab-preview__hints">
                <span className="yab-hint-item">
                  <span className="yab-keycap">␣</span>
                  <span>{t('yab.previewClose')}</span>
                </span>
                <span className="yab-hint-item">
                  <span className="yab-keycap">↵</span>
                  <span>{t('yab.paste')}</span>
                </span>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
