// 输入翻译（窗口见 Rust 的 translate::spotlight）：像 macOS 的聚焦搜索，屏幕中间偏上一条大输入框，
// 打字停一下（或按回车）下面就出各个源的译文。窗口高度跟着内容走：页面量好自己多高，告诉窗口改大小，
// 顶边不动、往下长。Esc 或点别处收起；下次打开时上次的字还在、整段选中，直接打字就替换掉。

import '@/views/ocr/ocr.css';

import { getCurrentWindow, LogicalSize } from '@tauri-apps/api/window';
import { Languages } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { system } from '@/lib/ipc';
import { shouldSkipSlowEntrance } from '@/lib/motion';

import { TranslateBox } from './TranslateBox';

/** 四周给阴影留的透明边（CSS 像素）：左右 24 与 Rust spotlight::WIDTH 一致，底部留 32 兜住向下投影与非整数 DPI 舍入 */
const PAD_X = 24;
const PAD_TOP = 20;
const PAD_BOTTOM = 32;
/** 顶栏输入区高度（CSS 像素）：68 + 20 + 32 = 120，与 Rust spotlight::HEIGHT 精确对齐 */
const BAR_HEIGHT = 68;
/** 窗口宽度（逻辑像素），和 Rust 的 spotlight::WIDTH 一致 */
const WIDTH = 720;
/** 窗口最小高度（逻辑像素） */
const MIN_HEIGHT = 120;
/** 打字停多久才翻译 */
const DEBOUNCE_MS = 450;

/** 按当前屏幕可用高度计算窗口上限与译文区最大高度，保证面板底边圆角与阴影永不超出屏幕底缘 */
export function computeSpotlightBounds(availHeight: number): { maxWindowHeight: number; maxResultsHeight: number } {
  const safeAvail = Number.isFinite(availHeight) && availHeight > 0 ? availHeight : 900;
  // Rust 侧将窗口顶边摆在工作区 22% 处，下方剩余 78%，这里封顶在 74% 留出安全余量
  const maxWindowHeight = Math.max(MIN_HEIGHT, Math.floor(safeAvail * 0.74));
  const maxResultsHeight = Math.max(180, maxWindowHeight - BAR_HEIGHT - PAD_TOP - PAD_BOTTOM - 4);
  return { maxWindowHeight, maxResultsHeight };
}

/** 按面板真实布局高度计算目标窗口高度（+2px 吸收 125%/150%/175% 缩放下的子像素舍入误差） */
export function computeTargetWindowHeight(panelHeight: number, availHeight: number): number {
  const { maxWindowHeight } = computeSpotlightBounds(availHeight);
  const raw = Math.max(MIN_HEIGHT, Math.ceil(panelHeight) + PAD_TOP + PAD_BOTTOM + 2);
  return Math.min(raw, maxWindowHeight);
}

/** 是否需要重新调整窗口高度：只要实际视口比目标高度矮哪怕 1px，必须立刻拉高，绝不跳过 */
export function needsWindowResize(targetH: number, lastSentH: number, actualInnerH: number, force: boolean): boolean {
  if (force) return true;
  if (actualInnerH < targetH) return true;
  if (targetH !== lastSentH) return true;
  return actualInnerH - targetH > 2;
}

export default function SpotlightView() {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [openSeq, setOpenSeq] = useState(0);
  const [maxResults, setMaxResults] = useState(() => computeSpotlightBounds(window.screen.availHeight).maxResultsHeight);
  const input = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const lastHeightRef = useRef(0);
  const inFlightRef = useRef(false);
  const queuedHeightRef = useRef<number | null>(null);

  const measurePanelHeight = () => {
    const el = panel.current;
    if (!el) return null;
    // offsetHeight / scrollHeight 不受入场弹簧 transform: scale 影响，同时兜底任何溢出高度
    return Math.max(el.offsetHeight, el.scrollHeight);
  };

  // 串行刷入异步 setSize，防止快速连发高度变化时旧的小尺寸乱序覆盖新尺寸
  const flushResize = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    let appliedH = 0;
    try {
      while (queuedHeightRef.current !== null) {
        const nextH = queuedHeightRef.current;
        queuedHeightRef.current = null;
        lastHeightRef.current = nextH;
        appliedH = nextH;
        try {
          await getCurrentWindow().setSize(new LogicalSize(WIDTH, nextH));
        } catch {
          // 忽略窗口瞬时不可用错误
        }
      }
    } finally {
      inFlightRef.current = false;
    }
    // 异步 IPC 期间若 DOM 又长高/变矮，再补一次最新测量（仅在目标高度确实改变时触发，避免死循环）
    const panelH = measurePanelHeight();
    if (panelH !== null) {
      const latestH = computeTargetWindowHeight(panelH, window.screen.availHeight);
      if (latestH !== appliedH && needsWindowResize(latestH, lastHeightRef.current, window.innerHeight, false)) {
        queuedHeightRef.current = latestH;
        void flushResize();
      }
    }
  }, []);

  // 窗口高度跟着面板实时同步
  const fitWindow = useCallback(
    (force = false) => {
      const panelH = measurePanelHeight();
      if (panelH === null) return;
      const h = computeTargetWindowHeight(panelH, window.screen.availHeight);
      if (!needsWindowResize(h, lastHeightRef.current, window.innerHeight, force)) return;
      queuedHeightRef.current = h;
      void flushResize();
    },
    [flushResize],
  );

  // 原地重播入场动画，绝不用 React key 卸载 .sp-panel（否则 ResizeObserver 会永久绑在已卸载的旧节点上导致底部截断）
  const replayEntrance = useCallback((instant: boolean) => {
    const el = panel.current;
    if (!el) return;
    el.classList.remove('sp-panel--entering');
    if (instant) {
      el.dataset.instant = 'true';
      return;
    }
    delete el.dataset.instant;
    void el.offsetWidth;
    el.classList.add('sp-panel--entering');
  }, []);

  const focusInput = useCallback(() => {
    const el = input.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);
  useEffect(focusInput, [focusInput]);

  useEvent('spotlight-show', () => {
    const receivedAt = performance.now();
    // 每次重新唤起时递增，让目标语言胶囊按方案 A 自动回到首位默认语言
    setOpenSeq((n) => n + 1);
    // 跨屏打开时刷新当前屏幕的译文区上限高度
    setMaxResults(computeSpotlightBounds(window.screen.availHeight).maxResultsHeight);
    fitWindow(true);
    requestAnimationFrame(() => {
      // 2c 规则：若从触发到首帧渲染已超过 280ms，直接落位不做入场动画
      replayEntrance(shouldSkipSlowEntrance(receivedAt, 280));
      focusInput();
      fitWindow(true);
    });
  });

  // 打字停一下再翻
  useEffect(() => {
    const id = window.setTimeout(() => setQuery(text.trim()), DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [text]);

  const hide = useCallback(() => void system.hideWindow().catch(() => getCurrentWindow().hide()), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // 下拉框（语言）开着时 Esc 先关下拉框
        if (document.querySelector('[data-radix-popper-content-wrapper], [role="listbox"]')) return;
        e.preventDefault();
        hide();
      }
    };
    window.addEventListener('keydown', onKey);
    const unlisten = getCurrentWindow().onFocusChanged(({ payload: focused }) => {
      if (!focused) hide();
    });
    return () => {
      window.removeEventListener('keydown', onKey);
      void unlisten.then((fn) => fn());
    };
  }, [hide]);

  useLayoutEffect(() => {
    const el = panel.current;
    if (!el) return;
    fitWindow(false);
    const ro = new ResizeObserver(() => fitWindow(false));
    ro.observe(el);
    // 折叠/展开卡片的 grid-template-rows 过渡结束时再兜底校准一次
    const onTransitionEnd = (e: TransitionEvent) => {
      if (e.propertyName === 'grid-template-rows' || e.propertyName === 'height' || e.propertyName === 'padding') {
        fitWindow(false);
      }
    };
    el.addEventListener('transitionend', onTransitionEnd);
    const onResize = () => {
      const nextMax = computeSpotlightBounds(window.screen.availHeight).maxResultsHeight;
      setMaxResults((prev) => (prev === nextMax ? prev : nextMax));
      if (inFlightRef.current) return;
      const panelH = measurePanelHeight();
      if (panelH === null) return;
      const needH = computeTargetWindowHeight(panelH, window.screen.availHeight);
      if (window.innerHeight < needH) {
        fitWindow(true);
      }
    };
    window.addEventListener('resize', onResize);
    return () => {
      ro.disconnect();
      el.removeEventListener('transitionend', onTransitionEnd);
      window.removeEventListener('resize', onResize);
    };
  }, [fitWindow]);

  useLayoutEffect(() => {
    fitWindow(false);
  }, [query, maxResults, fitWindow]);

  return (
    <div className="sp-root" style={{ padding: `${PAD_TOP}px ${PAD_X}px ${PAD_BOTTOM}px` }}>
      <div ref={panel} className="sp-panel sp-panel--entering" data-has-results={query ? '' : undefined}>
        <div className="sp-bar" data-tauri-drag-region>
          <Languages className="sp-bar__icon" size={22} strokeWidth={1.8} />
          <input
            ref={input}
            className="sp-input"
            value={text}
            placeholder={t('translate.spotlightPlaceholder')}
            spellCheck={false}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              // 回车：不等了，马上翻
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) setQuery(text.trim());
            }}
          />
          <kbd className="sp-kbd">Esc</kbd>
        </div>
        {query && (
          <div className="sp-results" style={{ maxHeight: maxResults }}>
            <TranslateBox text={query} compact resetKey={openSeq} />
          </div>
        )}
      </div>
      <style>{`
        html[data-view='spotlight'], html[data-view='spotlight'] body { background: transparent !important; overflow: hidden; }
        .sp-root { position: fixed; left: 0; top: 0; width: 100%; }
        .sp-panel {
          display: flex; flex-direction: column; overflow: hidden;
          border-radius: 18px; background: var(--cn-bg-elevated, var(--cn-bg));
          box-shadow: 0 0 0 0.5px var(--cn-separator), 0 2px 6px rgba(0,0,0,0.1), 0 12px 26px -6px rgba(0,0,0,0.3);
          transform-origin: center center;
        }
        .sp-panel--entering {
          animation:
            sp-in-tf var(--cn-m-panel-dur) var(--cn-m-panel-fallback-curve) backwards,
            cn-fade-in var(--cn-m-panel-op-dur) ease-out backwards;
        }
        @supports (animation-timing-function: linear(0, 1)) {
          .sp-panel--entering {
            animation:
              sp-in-tf var(--cn-m-panel-dur) var(--cn-m-panel-curve) backwards,
              cn-fade-in var(--cn-m-panel-op-dur) ease-out backwards;
          }
        }
        .sp-panel[data-instant='true'] { animation: none; }
        [data-theme='light'] .sp-panel { box-shadow: 0 0 0 0.5px rgba(0,0,0,0.16), 0 2px 6px rgba(0,0,0,0.08), 0 12px 26px -6px rgba(0,0,0,0.22); }
        @keyframes sp-in-tf {
          from { transform: translate3d(0, var(--cn-m-panel-offset), 0) scale(var(--cn-m-panel-scale)); }
        }
        .sp-bar {
          display: flex; align-items: center; gap: 14px; height: ${BAR_HEIGHT}px; padding: 0 18px 0 22px; flex: none;
        }
        .sp-panel--entering .sp-bar {
          animation: sp-bar-in var(--cn-m-panel-dur) var(--cn-m-ease-out) 22ms backwards;
        }
        .sp-panel[data-instant='true'] .sp-bar { animation: none; }
        @keyframes sp-bar-in {
          from { opacity: 0.72; transform: translate3d(0, 6px, 0); }
        }
        @media (prefers-reduced-motion: reduce) {
          .sp-panel--entering { animation: cn-fade-in 120ms ease-out backwards; }
          .sp-panel--entering .sp-bar { animation: none; }
        }
        [data-reduced-motion='true'] .sp-panel--entering { animation: cn-fade-in 120ms ease-out backwards; }
        [data-reduced-motion='true'] .sp-panel--entering .sp-bar { animation: none; }
        .sp-bar__icon { color: var(--cn-accent); flex: none; }
        .sp-input {
          flex: 1; min-width: 0; height: 100%; border: 0; outline: 0; background: transparent;
          font: 400 22px/1.2 var(--cn-font-sans); color: var(--cn-label); letter-spacing: 0.01em;
        }
        .sp-input::placeholder { color: var(--cn-label-tertiary); }
        .sp-kbd {
          flex: none; height: 22px; padding: 0 7px; display: inline-grid; place-items: center; border-radius: 6px;
          font: 500 11px/1 var(--cn-font-sans); color: var(--cn-label-tertiary); background: var(--cn-fill-tertiary, rgba(127,127,127,0.12));
        }
        .sp-results {
          display: flex; flex-direction: column; min-height: 0; overflow: hidden;
          border-top: 0.5px solid var(--cn-separator);
          animation: sp-results-in 200ms var(--cn-ease-out);
        }
        @keyframes sp-results-in { from { opacity: 0; } }
        .sp-results .tr-box { height: auto; flex: 1 1 auto; min-height: 0; padding: 10px 14px 14px; gap: 10px; }
        .sp-results .tr-box__langs, .sp-results .tr-box__foot { flex: none; }
        .sp-results .tr-box__cards { flex: 1 1 auto; min-height: 0; overflow-y: auto; gap: 8px; }
        .sp-results .tr-card { border-radius: 12px; padding: 8px 10px 10px 12px; background: var(--cn-fill-quaternary); box-shadow: inset 0 0 0 1px rgba(0,0,0,0.05); }
        [data-theme='dark'] .sp-results .tr-card { background: rgba(255,255,255,0.06); box-shadow: inset 0 0 0 1px rgba(255,255,255,0.06); }
        .sp-results .tr-card__body { font-size: 15px; line-height: 1.55; }
        .sp-results .tr-box__langs .cn-select-trigger { height: 28px; border-radius: 999px; background: var(--cn-fill-quaternary); box-shadow: none; }
      `}</style>
    </div>
  );
}
