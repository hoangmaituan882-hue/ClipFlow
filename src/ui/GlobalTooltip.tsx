// 全局自定义悬浮气泡宿主（挂载于 main.tsx）：
// - 彻底取代 Windows WebView2 原生白底黑框 title 悬浮提示
// - 自动接管页面中任意 [data-tip] 与残留原生 [title]（首次悬停即迁移为 data-tip，原生气泡永不出现）
// - 单一共享气泡跨邻近按钮平滑滑移（transitions.dev 17-tooltip 节奏），冷启动防误触延迟，移出/点击/Esc 立即收起
// - 支持 top-layer popover="manual"（可浮于原生 <dialog> 之上）、视口边界自动翻转与钳制、快捷键键帽分离渲染

import './global-tooltip.css';

import { useEffect, useId, useRef } from 'react';

import { useMotionStore } from '@/lib/motion';

const COLD_DELAY_MS = 240;
const WARM_WINDOW_MS = 380;
const EDGE_MARGIN = 8;
const OFFSET_PX = 8;

const SHORTCUT_PAREN_RE =
  /^(.*?)\s*[（(]\s*((?:(?:Ctrl|Alt|Shift|Cmd|Meta|Win)\s*\+\s*|[⌘⌥⌃⇧])[^\s）)]+|Esc|Tab|Enter|F\d{1,2})\s*[）)]$/i;
const SHORTCUT_SPACED_RE =
  /^(.*?)\s{2,}((?:(?:Ctrl|Alt|Shift|Cmd|Meta|Win)\s*\+\s*|[⌘⌥⌃⇧])\S+)$/i;

function parseTip(raw: string, explicitKbd?: string | null): { label: string; kbd: string } {
  const trimmed = raw.trim();
  if (explicitKbd?.trim()) {
    return { label: trimmed, kbd: explicitKbd.trim() };
  }
  const m1 = trimmed.match(SHORTCUT_PAREN_RE);
  if (m1 && m1[1]?.trim() && m1[2]?.trim()) {
    return { label: m1[1].trim(), kbd: m1[2].trim() };
  }
  const m2 = trimmed.match(SHORTCUT_SPACED_RE);
  if (m2 && m2[1]?.trim() && m2[2]?.trim()) {
    return { label: m2[1].trim(), kbd: m2[2].trim() };
  }
  return { label: trimmed, kbd: '' };
}

const IGNORED_TRUNCATE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'OPTION']);

/**
 * 判断元素是否真的处于单行省略截断态（scrollWidth > clientWidth）：
 * 先做 O(1) 像素宽度短路，只有确实溢出时才查 computedStyle，避免悬停抖动。
 */
function isTruncatedText(el: HTMLElement): boolean {
  if (IGNORED_TRUNCATE_TAGS.has(el.tagName) || el.isContentEditable) return false;
  if (el.dataset.noTruncateTip !== undefined) return false;
  if (el.clientWidth <= 0 || el.scrollWidth <= el.clientWidth + 1) return false;
  const cs = window.getComputedStyle(el);
  return (
    cs.textOverflow === 'ellipsis' &&
    (cs.overflowX === 'hidden' || cs.overflowX === 'clip') &&
    cs.whiteSpace === 'nowrap'
  );
}

function resolveTipText(el: HTMLElement): { raw: string; autoTruncated: boolean } | null {
  const explicit = el.dataset.tip?.trim();
  if (explicit) return { raw: explicit, autoTruncated: false };
  if (!isTruncatedText(el)) return null;
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  return text ? { raw: text, autoTruncated: true } : null;
}

const MAX_TRUNCATE_ANCESTOR_DEPTH = 3;

/**
 * 零回流显式提示查找：仅扫描 DOM 属性（title / data-tip），绝不在高频 pointerover / pointerout 路径中
 * 读取 clientWidth / scrollWidth / getComputedStyle。
 */
function findExplicitTipTrigger(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Element)) return null;
  // 灵动岛窗口采用紧贴胶囊的 SetWindowRgn 裁剪区，全局悬浮气泡会越界被腰斩；
  // 此处仍主动剥离原生 title 防止 WebView2 弹出白框，但不再展示自定义悬浮气泡。
  const suppressBubble = document.documentElement.dataset.view === 'island';
  let cur: Element | null = node;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (cur instanceof HTMLElement) {
      const nativeTitle = cur.getAttribute('title');
      if (nativeTitle && nativeTitle.trim()) {
        // 立刻剥离原生 title，杜绝 WebView2 原生白框弹出
        cur.removeAttribute('title');
        if (!suppressBubble) {
          cur.dataset.tip = nativeTitle.trim();
          return cur;
        }
      }
      if (!suppressBubble && cur.dataset.tip && cur.dataset.tip.trim()) {
        return cur;
      }
    }
    cur = cur.parentElement;
  }
  return null;
}

/**
 * 延迟截断文本检测：仅在鼠标停稳达到意图延迟（或键盘焦点）时才最多向上检查 3 层祖先，
 * 避免快速滑过列表/网格/时间轴时逐帧触发强制布局回流。
 */
function findTruncatedTipTrigger(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Element)) return null;
  if (document.documentElement.dataset.view === 'island') return null;
  let cur: Element | null = node;
  let depth = 0;
  while (
    cur &&
    cur !== document.body &&
    cur !== document.documentElement &&
    depth < MAX_TRUNCATE_ANCESTOR_DEPTH
  ) {
    if (cur instanceof HTMLElement && isTruncatedText(cur) && (cur.textContent ?? '').trim()) {
      return cur;
    }
    cur = cur.parentElement;
    depth += 1;
  }
  return null;
}

function isTriggerDisabled(el: HTMLElement): boolean {
  if (el.dataset.tipAllowDisabled === 'true') return false;
  return (
    el.getAttribute('aria-disabled') === 'true' ||
    el.classList.contains('is-disabled') ||
    el.hasAttribute('disabled')
  );
}

function normalizeText(s: string | null | undefined): string {
  return (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function GlobalTooltip() {
  const tipId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const kbdRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const root = rootRef.current;
    const labelEl = labelRef.current;
    const kbdEl = kbdRef.current;
    if (!root || !labelEl || !kbdEl) return;

    const supportsPopover = 'popover' in HTMLElement.prototype;
    if (supportsPopover) {
      root.setAttribute('popover', 'manual');
    }

    let activeEl: HTMLElement | null = null;
    let suppressedEl: HTMLElement | null = null;
    let describedEl: HTMLElement | null = null;
    let isShown = false;
    let lastHiddenAt = 0;
    let showTimer: number | null = null;
    let truncateTimer: number | null = null;
    let cleanupTimer: number | null = null;

    const clearTimers = () => {
      if (showTimer !== null) {
        window.clearTimeout(showTimer);
        showTimer = null;
      }
      if (truncateTimer !== null) {
        window.clearTimeout(truncateTimer);
        truncateTimer = null;
      }
      if (cleanupTimer !== null) {
        window.clearTimeout(cleanupTimer);
        cleanupTimer = null;
      }
    };

    const detachAria = () => {
      if (describedEl) {
        if (describedEl.getAttribute('aria-describedby') === tipId) {
          describedEl.removeAttribute('aria-describedby');
        }
        describedEl = null;
      }
    };

    const openTopLayer = () => {
      if (!supportsPopover) return;
      try {
        if (!root.matches(':popover-open')) {
          (root as HTMLElement & { showPopover: () => void }).showPopover();
        }
      } catch {
        // fallback: fixed + z-index 依旧可见
      }
    };

    const closeTopLayer = () => {
      if (!supportsPopover) return;
      try {
        if (root.matches(':popover-open')) {
          (root as HTMLElement & { hidePopover: () => void }).hidePopover();
        }
      } catch {
        // ignore
      }
    };

    const hide = (instant = false) => {
      clearTimers();
      detachAria();
      activeEl = null;
      if (!isShown) {
        closeTopLayer();
        return;
      }
      isShown = false;
      lastHiddenAt = performance.now();
      root.dataset.show = 'false';
      root.setAttribute('aria-hidden', 'true');
      if (instant) {
        closeTopLayer();
      } else {
        const { config, playbackRate } = useMotionStore.getState();
        const cleanupMs = Math.max(120, Math.round((120 * config.tooltipSpeed) / playbackRate) + 30);
        cleanupTimer = window.setTimeout(() => {
          cleanupTimer = null;
          if (!isShown) closeTopLayer();
        }, cleanupMs);
      }
    };

    const placeAndShow = (trigger: HTMLElement, glide: boolean) => {
      if (!trigger.isConnected || isTriggerDisabled(trigger)) {
        hide(true);
        return;
      }
      const resolved = resolveTipText(trigger);
      if (!resolved) {
        hide(true);
        return;
      }

      const { raw, autoTruncated } = resolved;
      const { label, kbd } = autoTruncated ? { label: raw, kbd: '' } : parseTip(raw, trigger.dataset.tipKbd);
      labelEl.textContent = label;
      kbdEl.textContent = kbd;

      // 先提升到 top-layer 以便拿到真实渲染尺寸（此时 surface 仍 opacity: 0）
      openTopLayer();

      const tr = trigger.getBoundingClientRect();
      if (tr.width === 0 && tr.height === 0) {
        hide(true);
        return;
      }

      const vw = document.documentElement.clientWidth || window.innerWidth;
      const vh = document.documentElement.clientHeight || window.innerHeight;
      const tipW = root.offsetWidth;
      const tipH = root.offsetHeight;

      const pref = trigger.dataset.tipSide;
      const spaceBelow = vh - tr.bottom - OFFSET_PX - EDGE_MARGIN;
      const spaceAbove = tr.top - OFFSET_PX - EDGE_MARGIN;
      let side: 'top' | 'bottom' = pref === 'top' ? 'top' : 'bottom';
      if (side === 'bottom' && spaceBelow < tipH && spaceAbove > spaceBelow) {
        side = 'top';
      } else if (side === 'top' && spaceAbove < tipH && spaceBelow > spaceAbove) {
        side = 'bottom';
      }

      const anchorCx = tr.left + tr.width / 2;
      let x = anchorCx - tipW / 2;
      x = Math.max(EDGE_MARGIN, Math.min(vw - tipW - EDGE_MARGIN, x));

      let y = side === 'bottom' ? tr.bottom + OFFSET_PX : tr.top - tipH - OFFSET_PX;
      y = Math.max(EDGE_MARGIN, Math.min(vh - tipH - EDGE_MARGIN, y));

      // 让指示小尖角即便在气泡靠边钳制时也对准触发按钮中心
      const arrowX = Math.max(12, Math.min(tipW - 12, anchorCx - x));

      root.dataset.side = side;
      root.style.setProperty('--gtt-arrow-x', `${Math.round(arrowX)}px`);

      if (!glide) {
        root.classList.add('is-snap');
        root.style.setProperty('--gtt-x', `${Math.round(x)}px`);
        root.style.setProperty('--gtt-y', `${Math.round(y)}px`);
        void root.offsetWidth;
        root.classList.remove('is-snap');
      } else {
        root.style.setProperty('--gtt-x', `${Math.round(x)}px`);
        root.style.setProperty('--gtt-y', `${Math.round(y)}px`);
      }

      // 无障碍：仅在提示文字不同于 aria-label 时绑定 aria-describedby，避免屏幕阅读器重复朗读
      detachAria();
      const accName = normalizeText(trigger.getAttribute('aria-label') || trigger.textContent);
      if (
        !trigger.hasAttribute('aria-describedby') &&
        accName !== normalizeText(raw) &&
        accName !== normalizeText(label)
      ) {
        trigger.setAttribute('aria-describedby', tipId);
        describedEl = trigger;
      }

      isShown = true;
      root.dataset.show = 'true';
      root.setAttribute('aria-hidden', 'false');
    };

    const scheduleShow = (trigger: HTMLElement, fromFocus: boolean) => {
      if (isTriggerDisabled(trigger)) {
        hide();
        return;
      }
      if (activeEl === trigger && isShown) {
        // 同一按钮动态文案更新（如预览/编辑切换、置顶切换）时即时刷新
        placeAndShow(trigger, true);
        return;
      }

      const wasShown = isShown;
      const isWarm = wasShown || performance.now() - lastHiddenAt < WARM_WINDOW_MS;
      clearTimers();
      activeEl = trigger;

      if (fromFocus || isWarm) {
        placeAndShow(trigger, wasShown);
      } else {
        showTimer = window.setTimeout(() => {
          showTimer = null;
          if (activeEl === trigger) {
            placeAndShow(trigger, false);
          }
        }, COLD_DELAY_MS);
      }
    };

    const scheduleTruncateProbe = (target: Element) => {
      if (document.documentElement.dataset.view === 'island') return;
      if (truncateTimer !== null) {
        window.clearTimeout(truncateTimer);
        truncateTimer = null;
      }
      const wasShown = isShown;
      const isWarm = wasShown || performance.now() - lastHiddenAt < WARM_WINDOW_MS;
      truncateTimer = window.setTimeout(() => {
        truncateTimer = null;
        if (!target.isConnected) return;
        const trunc = findTruncatedTipTrigger(target);
        if (!trunc || trunc === suppressedEl) return;
        activeEl = trunc;
        placeAndShow(trunc, wasShown);
      }, isWarm ? 120 : COLD_DELAY_MS);
    };

    const onPointerOver = (e: PointerEvent) => {
      if (e.pointerType === 'touch') return;
      const trigger = findExplicitTipTrigger(e.target);
      if (suppressedEl && trigger !== suppressedEl) {
        suppressedEl = null;
      }
      if (trigger) {
        if (trigger === suppressedEl) return;
        scheduleShow(trigger, false);
        return;
      }
      if (activeEl) hide();
      if (e.target instanceof Element) {
        scheduleTruncateProbe(e.target);
      }
    };

    const onPointerOut = (e: PointerEvent) => {
      if (truncateTimer !== null) {
        window.clearTimeout(truncateTimer);
        truncateTimer = null;
      }
      const next = e.relatedTarget;
      if (suppressedEl && (!(next instanceof Node) || !suppressedEl.contains(next))) {
        suppressedEl = null;
      }
      if (!activeEl) return;
      if (next instanceof Node && activeEl.contains(next)) return;
      const nextTrigger = findExplicitTipTrigger(next);
      if (nextTrigger && nextTrigger !== activeEl) {
        scheduleShow(nextTrigger, false);
        return;
      }
      hide();
    };

    const onFocusIn = (e: FocusEvent) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      // 仅在键盘导航焦点时展示（避免点击按钮后聚焦又弹出气泡）
      let focusVisible = false;
      try {
        focusVisible = target.matches(':focus-visible');
      } catch {
        focusVisible = false;
      }
      if (!focusVisible) return;
      const trigger = findExplicitTipTrigger(target) ?? findTruncatedTipTrigger(target);
      if (trigger) scheduleShow(trigger, true);
    };

    const onFocusOut = () => {
      if (activeEl) hide();
    };

    const onPointerDown = (e: PointerEvent) => {
      if (truncateTimer !== null) {
        window.clearTimeout(truncateTimer);
        truncateTimer = null;
      }
      suppressedEl = findExplicitTipTrigger(e.target) ?? activeEl;
      if (activeEl || isShown) hide(true);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (activeEl || isShown)) {
        hide(true);
      }
    };

    const onScrollOrBlur = () => {
      if (activeEl || isShown) hide(true);
    };

    document.addEventListener('pointerover', onPointerOver, true);
    document.addEventListener('pointerout', onPointerOut, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScrollOrBlur, true);
    window.addEventListener('resize', onScrollOrBlur);
    window.addEventListener('blur', onScrollOrBlur);

    return () => {
      clearTimers();
      detachAria();
      closeTopLayer();
      document.removeEventListener('pointerover', onPointerOver, true);
      document.removeEventListener('pointerout', onPointerOut, true);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScrollOrBlur, true);
      window.removeEventListener('resize', onScrollOrBlur);
      window.removeEventListener('blur', onScrollOrBlur);
    };
  }, [tipId]);

  return (
    <div
      ref={rootRef}
      id={tipId}
      className="cn-gtt"
      role="tooltip"
      aria-hidden="true"
      data-show="false"
      data-side="bottom"
    >
      <div className="cn-gtt__surface">
        <span ref={labelRef} className="cn-gtt__label" />
        <kbd ref={kbdRef} className="cn-gtt__kbd" />
      </div>
    </div>
  );
}
