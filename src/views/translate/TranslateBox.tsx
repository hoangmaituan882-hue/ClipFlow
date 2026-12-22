// 翻译区（规格 04 §8.1）：原文语言 ▾ · ⇅ 交换 · 译文语言 ▾ · 译文 · 复制译文。
// 加载中用骨架屏（三条灰线呼吸），不用转圈。
//
// 两种模式（设置 → 翻译 → 同时显示多个翻译源）：
// - 多源：每个已开启的源各占一张卡片、各自并发请求，按设置里的顺序排，第一张是默认源
// - 单源：只显示一个结果，默认源失败时 Rust 侧自动降级到下一个；可手动指定源

import { useQuery } from '@tanstack/react-query';
import { ArrowDownUp, Check, ChevronRight, Copy, RotateCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { capture, system, translate } from '@/lib/ipc';
import { useSettings, useSettingsStore } from '@/lib/settings';
import type { ProviderInfo, QuickTargetLang, TranslateResult, TranslateTargetMode } from '@/lib/types';
import { Button, IconButton, Select, Skeleton } from '@/ui/controls';
import { notify } from '@/ui/overlays';
import { SpeakButton } from '@/ui/SpeakButton';

import { ProviderLogo } from './ProviderLogo';
import { TargetLangControl } from './TargetLangControl';
import {
  normalizeQuickTargets,
  normalizeTargetMode,
  resolveInitialTarget,
  resolvePostReorderTarget,
  resolveSwapTarget,
} from './targetLangModel';

export const LANGS = ['zh', 'zh-TW', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'ru', 'pt', 'it', 'ar', 'th', 'vi'];

type State = { loading: boolean; result: TranslateResult | null; error: string | null };

/** 发一次翻译请求：仅文字变化时防抖 350ms（可能仍在编辑），切换语言或翻译源时 0ms 立即重翻。 */
function useTranslate(text: string, from: string, to: string, provider: string, ready: boolean) {
  const [state, setState] = useState<State>({ loading: false, result: null, error: null });
  const seq = useRef(0);
  const prevTextRef = useRef<string | null>(null);
  const run = useCallback(async () => {
    if (!ready || !text.trim()) return;
    const id = ++seq.current;
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const result = await translate.text({ text, from, to, provider });
      if (id === seq.current) setState({ loading: false, result, error: null });
    } catch (err) {
      if (id === seq.current) setState({ loading: false, result: null, error: err instanceof Error ? err.message : String(err) });
    }
  }, [text, from, to, provider, ready]);
  useEffect(() => {
    if (!ready) return;
    const immediate = prevTextRef.current !== null && prevTextRef.current === text;
    prevTextRef.current = text;
    if (immediate) {
      void run();
      return;
    }
    const id = window.setTimeout(() => void run(), 350);
    return () => window.clearTimeout(id);
  }, [run, text, ready]);
  return { ...state, run };
}

/** 折起来的翻译源（记在本机，下次打开还是折着） */
const COLLAPSED_KEY = 'tr-collapsed';
function loadCollapsed(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}
function saveCollapsed(id: string, collapsed: boolean) {
  const set = loadCollapsed();
  if (collapsed) set.add(id);
  else set.delete(id);
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...set]));
  } catch {
    // 存不了就只在这次有效
  }
}

function copyText(text: string, done: string) {
  capture
    .writeText(text)
    .then(() => notify.success(done))
    .catch(notify.error);
}

export function TranslateBox({
  text,
  compact = false,
  actions,
  fontSize,
  resetKey,
}: {
  text: string;
  compact?: boolean;
  /** 语言那一行右侧的按钮（划词面板放"问 AI"和关闭） */
  actions?: ReactNode;
  fontSize?: number;
  /** 面板重新打开或切换任务时递增，按方案 A 回到当前模式的默认目标语言 */
  resetKey?: string | number;
}) {
  const { t } = useTranslation();
  const settings = useSettings();
  const settingsReady = settings !== null;
  const targetMode = normalizeTargetMode(settings?.translate.targetMode);
  const quickTargets = useMemo(
    () => normalizeQuickTargets(settings?.translate.quickTargets),
    [settings?.translate.quickTargets],
  );
  const dropdownTarget = settings?.translate.targetLanguage || 'auto';
  const defaultTarget = resolveInitialTarget(targetMode, quickTargets, dropdownTarget);

  const [from, setFrom] = useState('auto');
  const [toOverride, setToOverride] = useState<string | null>(null);
  const to = toOverride ?? defaultTarget;
  const [detected, setDetected] = useState<{ from: string; to: string } | null>(null);
  const providers = useQuery({ queryKey: ['translate-providers'], queryFn: translate.providers });
  const active = (providers.data ?? []).filter((p) => p.enabled && p.configured);
  const multi = (settings?.translate.showAllProviders ?? true) && active.length > 1;

  // 窗口重开 / 切换模式 / 在设置里修改默认目标语言时，恢复跟随默认目标语言（方案 A）
  const prevResetRef = useRef(resetKey);
  useEffect(() => {
    if (prevResetRef.current === resetKey) return;
    prevResetRef.current = resetKey;
    setToOverride(null);
  }, [resetKey]);

  const prevModeRef = useRef(targetMode);
  useEffect(() => {
    if (prevModeRef.current === targetMode) return;
    prevModeRef.current = targetMode;
    setToOverride(null);
  }, [targetMode]);

  const prevDefaultRef = useRef(defaultTarget);
  useEffect(() => {
    if (prevDefaultRef.current === defaultTarget) return;
    prevDefaultRef.current = defaultTarget;
    setToOverride(null);
  }, [defaultTarget]);

  const langOptions = LANGS.map((l) => ({ value: l, label: t(`lang.${l}`) }));
  const targetOptions = [{ value: 'auto', label: t('translate.autoTarget') }, ...langOptions];

  const handleReorderCapsule = useCallback(
    (nextOrder: QuickTargetLang[]) => {
      const { nextTarget, defaultChanged } = resolvePostReorderTarget(quickTargets, nextOrder, to);
      if (defaultChanged) {
        setToOverride(null);
      } else if (toOverride !== null) {
        setToOverride(nextTarget);
      }
      void useSettingsStore
        .getState()
        .update((d) => {
          d.translate.quickTargets = nextOrder;
        })
        .catch(() => undefined);
    },
    [quickTargets, to, toOverride],
  );

  const handleToggleMode = useCallback((nextMode: TranslateTargetMode) => {
    setToOverride(null);
    void useSettingsStore
      .getState()
      .update((d) => {
        d.translate.targetMode = nextMode;
      })
      .catch(() => undefined);
  }, []);

  const swap = () => {
    const src = from === 'auto' ? (detected?.from ?? 'auto') : from;
    const dst = to === 'auto' ? (detected?.to ?? 'auto') : to;
    setFrom(dst);
    setToOverride(resolveSwapTarget(targetMode, quickTargets, src, dst));
  };

  return (
    <div className={compact ? 'tr-box tr-box--compact' : 'tr-box'} style={fontSize ? ({ '--tr-font': `${fontSize}px` } as React.CSSProperties) : undefined}>
      {/* 这一行的空白处（控件之间的缝、两头的留白）都可以拖动面板 */}
      <div className="tr-box__langs" data-tauri-drag-region>
        <Select value={from} width={compact ? 96 : 110} options={[{ value: 'auto', label: t('lang.auto') }, ...langOptions]} onChange={setFrom} />
        <IconButton icon={ArrowDownUp} size="sm" label={t('translate.swap')} onClick={swap} />
        <TargetLangControl
          mode={targetMode}
          value={to}
          quickTargets={quickTargets}
          options={targetOptions}
          width={compact ? 96 : 110}
          onSelectDropdown={setToOverride}
          onSelectCapsule={setToOverride}
          onReorderCapsule={handleReorderCapsule}
          onToggleMode={handleToggleMode}
        />
        {/* 空白处可以拖动面板 */}
        <span className="tr-box__spacer" data-tauri-drag-region />
        {actions}
      </div>
      {multi ? (
        <div className="tr-box__cards">
          {active.map((p, i) => (
            <ProviderCard
              key={p.id}
              index={i}
              text={text}
              from={from}
              to={to}
              ready={settingsReady}
              provider={p}
              primary={i === 0}
              onDetected={i === 0 ? setDetected : undefined}
            />
          ))}
        </div>
      ) : (
        <SingleResult text={text} from={from} to={to} ready={settingsReady} providers={active} compact={compact} onDetected={setDetected} />
      )}
    </div>
  );
}

function ProviderCard({
  index,
  text,
  from,
  to,
  ready,
  provider,
  primary,
  onDetected,
}: {
  /** 第几张：入场时一张接一张地出来 */
  index: number;
  text: string;
  from: string;
  to: string;
  ready: boolean;
  provider: ProviderInfo;
  primary: boolean;
  onDetected?: (d: { from: string; to: string }) => void;
}) {
  const { t } = useTranslation();
  const { loading, result, error, run } = useTranslate(text, from, to, provider.id, ready);
  const [collapsed, setCollapsed] = useState(() => loadCollapsed().has(provider.id));
  useEffect(() => {
    if (result) onDetected?.({ from: result.from, to: result.to });
  }, [result, onDetected]);
  const toggle = () => {
    saveCollapsed(provider.id, !collapsed);
    setCollapsed(!collapsed);
  };
  // 点了复制：按钮上的图标换成对勾一小会儿（面板常常就在手边，不用等右下角的提示）
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <section
      className="tr-card"
      data-primary={primary || undefined}
      data-collapsed={collapsed || undefined}
      style={{ '--tr-i': Math.min(index, 6) } as React.CSSProperties}
    >
      <header
        className="tr-card__head"
        role="button"
        tabIndex={0}
        aria-expanded={!collapsed}
        title={collapsed ? t('translate.expand') : t('translate.collapse')}
        onClick={toggle}
        onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle())}
      >
        <ChevronRight className="tr-card__chev" size={13} strokeWidth={2} />
        <ProviderLogo id={provider.id} size={15} />
        <span className="tr-card__name">{provider.name}</span>
        {primary && <span className="tr-card__badge">{t('settings.translate.default')}</span>}
        {/* 折起来时在标题后面露一行译文 */}
        <span className="tr-card__peek">{collapsed && result ? result.text : ''}</span>
        <span className="tr-card__tools" onClick={(e) => e.stopPropagation()}>
          {error && <IconButton icon={RotateCw} size="sm" label={t('common.retry')} onClick={() => void run()} />}
          <SpeakButton text={result?.text ?? ''} lang={result?.to} />
          <IconButton
            icon={copied ? Check : Copy}
            size="sm"
            className={copied ? 'tr-card__copied' : undefined}
            label={t('translate.copy')}
            disabled={!result}
            onClick={() => {
              if (!result) return;
              copyText(result.text, t('translate.copied'));
              setCopied(true);
            }}
          />
        </span>
      </header>
      {/* 折叠 / 展开是把这一层的高度在 0 和内容高度之间过渡（网格的 0fr ↔ 1fr），不是直接拿掉 */}
      <div className="tr-card__fold" aria-hidden={collapsed || undefined}>
        <div className="tr-card__body cn-selectable">
          {loading && !result ? (
            <Skeleton />
          ) : error ? (
            <div className="tr-box__error">{error}</div>
          ) : (
            // 译文到了：换一个 key 让它重新入场（从略模糊、偏下一点浮上来）
            <div key={result?.text} className="tr-reveal" style={{ opacity: loading ? 0.5 : undefined }}>
              {result?.text}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function SingleResult({
  text,
  from,
  to,
  ready,
  providers,
  compact,
  onDetected,
}: {
  text: string;
  from: string;
  to: string;
  ready: boolean;
  providers: ProviderInfo[];
  compact: boolean;
  onDetected: (d: { from: string; to: string }) => void;
}) {
  const { t } = useTranslation();
  const [provider, setProvider] = useState('auto');
  const { loading, result, error, run } = useTranslate(text, from, to, provider, ready);
  useEffect(() => {
    if (result) onDetected({ from: result.from, to: result.to });
  }, [result, onDetected]);
  const usedProvider = providers.find((p) => p.id === result?.provider)?.name;
  return (
    <>
      <div className="tr-box__result cn-selectable">
        {loading && !result ? (
          <Skeleton />
        ) : error ? (
          <div className="tr-box__error">
            <div>{error}</div>
            <div className="tr-box__error-actions">
              <Button size="sm" icon={RotateCw} onClick={() => void run()}>
                {t('common.retry')}
              </Button>
              <Button size="sm" onClick={() => void system.showMain('settings:translate')}>
                {t('translate.openSettings')}
              </Button>
            </div>
          </div>
        ) : (
          <div key={result?.text} className="tr-reveal" style={{ opacity: loading ? 0.5 : undefined }}>
            {result?.text}
          </div>
        )}
      </div>
      <div className="tr-box__foot">
        {compact ? (
          <span className="tr-box__provider">{usedProvider && `${usedProvider}${result?.cached ? ` · ${t('translate.cached')}` : ''}`}</span>
        ) : (
          <Select
            value={provider}
            width={120}
            options={[{ value: 'auto', label: t('translate.autoProvider') }, ...providers.map((p) => ({ value: p.id, label: p.name }))]}
            onChange={setProvider}
          />
        )}
        <SpeakButton text={result?.text ?? ''} lang={result?.to} />
        <Button size="sm" icon={Copy} disabled={!result} onClick={() => result && copyText(result.text, t('translate.copied'))}>
          {t('translate.copy')}
        </Button>
      </div>
    </>
  );
}
