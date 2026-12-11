// 动效实时调节面板（Section 4）：
// - 开发环境默认可用，也可在「设置 → 开发者」中随时开关或嵌入使用
// - 滑块实时写入 :root 上的 --cn-m-* 令牌，驱动全应用真实组件
// - 支持 1x / 0.25x 倍速、Replay 重放（松手即自动重放）、条件显示的 Reset、实时曲线峰值图与一键复制令牌

import './motion-tuning.css';

import { Check, CheckCircle2, Copy, Play, RotateCcw, SlidersHorizontal, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  formatMotionTokensCss,
  getCurveForKind,
  isDevBuild,
  isKindModified,
  MOTION_DEFAULTS,
  MOTION_EXPRESSIVE_PRESET,
  MOTION_MACOS_PRESET,
  sampleCubicBezier,
  useMotionStore,
  type MotionConfig,
  type MotionKind,
} from '@/lib/motion';
import { Button, Collapsible, IconButton, Segmented, Slider } from '@/ui/controls';
import { confirmDialog, notify } from '@/ui/overlays';

interface RowSpec {
  key: keyof MotionConfig;
  label: string;
  min: number;
  max: number;
  step: number;
  unit: string;
  /** Optional custom formatter (e.g. showing bounce y1 as overshoot %) */
  format?: (val: number) => string;
  /** Optional parser when editing the numeric box directly */
  parse?: (raw: string) => number | null;
}

const TAB_ITEMS: { value: MotionKind; label: string; code: string }[] = [
  { value: 'menu', label: 'Menu', code: '2a' },
  { value: 'submenu', label: 'Submenu', code: '2b' },
  { value: 'panel', label: 'Panel', code: '2c' },
  { value: 'preview', label: 'Preview', code: '2d' },
  { value: 'toolbar', label: 'Toolbar', code: '2e' },
  { value: 'tooltip', label: 'Tooltip', code: '2f' },
  { value: 'accordion', label: 'Accordion', code: '2g' },
  { value: 'list', label: 'List', code: '2h' },
  { value: 'toast', label: 'Toast', code: '2i' },
  { value: 'tab', label: 'Tab', code: '2j' },
];

function bounceOvershootStr(y1: number): string {
  const sample = sampleCubicBezier(0.2, y1, 0.35, 1, 360);
  return `+${sample.overshootPct.toFixed(1)}`;
}

function rowsForKind(kind: MotionKind): RowSpec[] {
  const speedKey = `${kind}Speed` as keyof MotionConfig;
  const speedRow: RowSpec = { key: speedKey, label: 'Speed', min: 0.5, max: 2, step: 0.05, unit: '×' };

  switch (kind) {
    case 'menu':
      return [
        { key: 'menuSquash', label: 'Squash', min: 0.5, max: 1, step: 0.01, unit: '×' },
        { key: 'menuOffset', label: 'Offset', min: 0, max: 24, step: 1, unit: 'px' },
        {
          key: 'menuBounceY1',
          label: 'Bounce',
          min: 1,
          max: 2.2,
          step: 0.01,
          unit: '%',
          format: bounceOvershootStr,
        },
        speedRow,
      ];
    case 'submenu':
      return [
        { key: 'submenuSquash', label: 'Squash', min: 0.5, max: 1, step: 0.01, unit: '×' },
        { key: 'submenuOffset', label: 'Offset', min: 0, max: 24, step: 1, unit: 'px' },
        {
          key: 'submenuBounceY1',
          label: 'Bounce',
          min: 1,
          max: 2.2,
          step: 0.01,
          unit: '%',
          format: bounceOvershootStr,
        },
        speedRow,
      ];
    case 'panel':
      return [
        { key: 'panelScale', label: 'Start scale', min: 0.6, max: 1, step: 0.01, unit: '×' },
        { key: 'panelDampingRatio', label: 'Damping', min: 0.35, max: 1, step: 0.01, unit: 'ζ' },
        speedRow,
      ];
    case 'preview':
      return [
        { key: 'previewScale', label: 'Start scale', min: 0.5, max: 1, step: 0.01, unit: '×' },
        { key: 'previewDamping', label: 'Damping', min: 16, max: 50, step: 1, unit: 'c' },
        speedRow,
      ];
    case 'toolbar':
      return [
        { key: 'toolbarLag', label: 'Lag', min: 0, max: 120, step: 2, unit: 'ms' },
        { key: 'toolbarSlide', label: 'Slide', min: 0, max: 40, step: 1, unit: 'px' },
        speedRow,
      ];
    case 'tooltip':
      return [
        { key: 'tooltipDuration', label: 'Duration', min: 60, max: 320, step: 5, unit: 'ms' },
        { key: 'tooltipOffset', label: 'Offset', min: 0, max: 16, step: 1, unit: 'px' },
        { key: 'tooltipStagger', label: 'Stagger', min: 0, max: 60, step: 5, unit: 'ms' },
        speedRow,
      ];
    case 'accordion':
      return [
        { key: 'accordionDuration', label: 'Duration', min: 120, max: 500, step: 10, unit: 'ms' },
        { key: 'accordionOffset', label: 'Offset', min: 0, max: 24, step: 1, unit: 'px' },
        { key: 'accordionStagger', label: 'Stagger', min: 0, max: 100, step: 5, unit: 'ms' },
        speedRow,
      ];
    case 'list':
      return [
        { key: 'listDuration', label: 'Duration', min: 120, max: 480, step: 10, unit: 'ms' },
        { key: 'listOffset', label: 'Offset', min: 0, max: 24, step: 1, unit: 'px' },
        { key: 'listStagger', label: 'Stagger', min: 0, max: 80, step: 5, unit: 'ms' },
        speedRow,
      ];
    case 'toast':
      return [
        { key: 'toastDuration', label: 'Duration', min: 200, max: 700, step: 10, unit: 'ms' },
        { key: 'toastOffset', label: 'Offset', min: 0, max: 32, step: 1, unit: 'px' },
        { key: 'toastStagger', label: 'Stagger', min: 0, max: 80, step: 5, unit: 'ms' },
        speedRow,
      ];
    case 'tab':
      return [
        { key: 'tabDuration', label: 'Duration', min: 120, max: 480, step: 10, unit: 'ms' },
        { key: 'tabOffset', label: 'Offset', min: 0, max: 24, step: 1, unit: 'px' },
        { key: 'tabStagger', label: 'Stagger', min: 0, max: 80, step: 5, unit: 'ms' },
        speedRow,
      ];
  }
}

function CurveGraph({ kind, config, playbackRate }: { kind: MotionKind; config: MotionConfig; playbackRate: 1 | 0.25 }) {
  const curve = useMemo(() => getCurveForKind(kind, config, playbackRate), [kind, config, playbackRate]);
  const W = 340;
  const H = 74;
  const padTop = 18;
  const padBottom = 6;
  const maxVal = Math.max(1.22, curve.peakValue + 0.08);
  const toX = (t: number) => Math.max(0, Math.min(W, t * W));
  const toY = (v: number) => H - padBottom - (v / maxVal) * (H - padTop - padBottom);

  const pathD = curve.points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(p.t).toFixed(1)},${toY(p.v).toFixed(1)}`)
    .join(' ');
  const yOne = toY(1);
  const peakX = curve.overshootPct > 0 && curve.durationMs > 0 ? toX(curve.peakMs / curve.durationMs) : 0;
  const peakY = toY(curve.peakValue);

  return (
    <div className="mt-graph">
      <div className="mt-graph__head">
        <span>{curve.durationMs}ms</span>
        <span className="mt-graph__peak">
          {curve.overshootPct > 0.05
            ? `+${curve.overshootPct.toFixed(1)}% @ ${curve.peakMs}ms`
            : `No overshoot · ${curve.durationMs}ms`}
        </span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
        <line x1={0} y1={yOne} x2={W} y2={yOne} stroke="var(--cn-separator)" strokeDasharray="3 3" strokeWidth={1} />
        <path d={pathD} fill="none" stroke="var(--cn-accent)" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
        {curve.overshootPct > 0.05 && (
          <>
            <line x1={peakX} y1={yOne} x2={peakX} y2={peakY} stroke="var(--cn-accent)" strokeOpacity={0.4} strokeWidth={1} />
            <circle cx={peakX} cy={peakY} r={3.5} fill="var(--cn-accent)" />
            <text
              x={Math.min(W - 44, Math.max(4, peakX + 6))}
              y={Math.max(11, peakY - 4)}
              fill="var(--cn-accent)"
              fontSize="9.5"
              fontFamily="var(--cn-font-mono)"
              fontWeight="600"
            >
              +{curve.overshootPct.toFixed(1)}%
            </text>
          </>
        )}
      </svg>
    </div>
  );
}

function ReplayStage({ kind, replayTick }: { kind: MotionKind; replayTick: number }) {
  const [accOpen, setAccOpen] = useState(true);

  // For accordion replay: quickly collapse then open on the next frame so the full 2g expand runs live
  useEffect(() => {
    if (kind !== 'accordion') return;
    setAccOpen(false);
    const id = requestAnimationFrame(() => {
      requestAnimationFrame(() => setAccOpen(true));
    });
    return () => cancelAnimationFrame(id);
  }, [kind, replayTick]);

  return (
    <div className="mt-stage">
      <span className="mt-stage__hint">{TAB_ITEMS.find((t) => t.value === kind)?.code}</span>
      {kind === 'menu' && (
        <div key={`menu-${replayTick}`} className="mt-demo-menu">
          <div className="mt-demo-menu__item mt-demo-menu__item--hi">
            <span>Copy</span>
            <span>⌘C</span>
          </div>
          <div className="mt-demo-menu__item">
            <span>Pin to top</span>
            <span>⌘P</span>
          </div>
          <div className="mt-demo-menu__item">
            <span>Move to group</span>
            <span>›</span>
          </div>
        </div>
      )}
      {kind === 'submenu' && (
        <div className="mt-demo-sub-wrap">
          <div className="mt-demo-sub-parent">
            <div className="mt-demo-menu__item mt-demo-menu__item--hi">
              <span>Group</span>
              <span>›</span>
            </div>
          </div>
          <div key={`sub-${replayTick}`} className="mt-demo-sub">
            <div className="mt-demo-menu__item">Work</div>
            <div className="mt-demo-menu__item">Snippets</div>
            <div className="mt-demo-menu__item">Archive</div>
          </div>
        </div>
      )}
      {kind === 'panel' && (
        <div key={`panel-${replayTick}`} className="mt-demo-panel">
          <div style={{ fontWeight: 600, fontSize: 12.5, marginBottom: 4 }}>Command / Dialog</div>
          <div style={{ fontSize: 11, color: 'var(--cn-label-secondary)' }}>Centered spring · ζ damped</div>
        </div>
      )}
      {kind === 'preview' && (
        <div key={`preview-${replayTick}`} className="mt-demo-preview">
          <div style={{ fontWeight: 600, fontSize: 12 }}>Clicked Preview</div>
          <div className="mt-demo-preview__btns">
            <span className="mt-demo-preview__btn">Copy</span>
            <span className="mt-demo-preview__btn">Close</span>
          </div>
        </div>
      )}
      {kind === 'toolbar' && (
        <div key={`tb-${replayTick}`} className="mt-demo-toolbar">
          <div className="mt-demo-toolbar__mat">
            <div className="mt-demo-toolbar__content">
              <span className="mt-demo-toolbar__btn">Rect</span>
              <span className="mt-demo-toolbar__btn">Arrow</span>
              <span className="mt-demo-toolbar__btn">OCR</span>
              <span className="mt-demo-toolbar__btn">Save</span>
            </div>
          </div>
        </div>
      )}
      {kind === 'tooltip' && (
        <div key={`tt-${replayTick}`} className="mt-demo-tooltip">
          Quick Look · Space
        </div>
      )}
      {kind === 'accordion' && (
        <div className="mt-demo-acc">
          <div className="mt-demo-acc__row">
            <div>Provider configuration</div>
            <Collapsible open={accOpen}>
              <div className="mt-demo-acc__sub">API key, base URL & latency check slide in cleanly.</div>
            </Collapsible>
          </div>
          <div className="mt-demo-acc__row" style={{ color: 'var(--cn-label-secondary)' }}>
            Next row moves smoothly with it
          </div>
        </div>
      )}
      {kind === 'list' && (
        <div key={`list-${replayTick}`} className="mt-demo-list">
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="mt-demo-list__item" style={{ '--mt-i': i } as React.CSSProperties}>
              #{i + 1}
            </div>
          ))}
        </div>
      )}
      {kind === 'toast' && (
        <div key={`toast-${replayTick}`} className="mt-demo-toast">
          <CheckCircle2 size={14} color="var(--cn-green)" />
          <span>Copied to clipboard</span>
        </div>
      )}
      {kind === 'tab' && (
        <div key={`tab-${replayTick}`} className="mt-demo-tab">
          Incoming view slides from travel direction
        </div>
      )}
    </div>
  );
}

export function MotionTuningPanel({ embedded = false }: { embedded?: boolean }) {
  const { t } = useTranslation();
  const {
    config,
    playbackRate,
    devPanelEnabled,
    panelExpanded,
    activeKind,
    replayTick,
    setParam,
    setPlaybackRate,
    setPanelExpanded,
    setActiveKind,
    resetKind,
    applyPreset,
    triggerReplay,
  } = useMotionStore();

  const [copied, setCopied] = useState(false);
  const [pos, setPos] = useState<{ x: number; y: number }>(() => ({
    x: typeof window !== 'undefined' ? Math.max(16, window.innerWidth - 416) : 24,
    y: 56,
  }));
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  // Ctrl+Shift+M quick toggle when enabled in floating mode
  useEffect(() => {
    if (embedded || !devPanelEnabled) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        setPanelExpanded(!useMotionStore.getState().panelExpanded);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [embedded, devPanelEnabled, setPanelExpanded]);

  if (!embedded && !devPanelEnabled) return null;

  if (!embedded && !panelExpanded) {
    return (
      <button
        type="button"
        className="mt-launcher"
        onClick={() => setPanelExpanded(true)}
        title={t('settings.developer.motionPanelOpenHint')}
      >
        <span className="mt-launcher__dot" />
        <SlidersHorizontal size={13} strokeWidth={1.75} />
        <span>{t('settings.developer.motionPill')}</span>
      </button>
    );
  }

  const rows = rowsForKind(activeKind);
  const modified = isKindModified(activeKind, config);

  const handleCopy = async () => {
    const css = formatMotionTokensCss(config);
    try {
      await navigator.clipboard.writeText(css);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      notify.info(t('settings.developer.copyFailed'));
    }
  };

  const handleHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (embedded || (e.target as HTMLElement).closest('button')) return;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.clientX, startY: e.clientY, origX: pos.x, origY: pos.y };
  };

  const handleHeaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const nx = Math.max(8, Math.min(window.innerWidth - 120, d.origX + (e.clientX - d.startX)));
    const ny = Math.max(8, Math.min(window.innerHeight - 80, d.origY + (e.clientY - d.startY)));
    setPos({ x: nx, y: ny });
  };

  const handleHeaderPointerUp = () => {
    dragRef.current = null;
  };

  const handleRealTest = () => {
    if (activeKind === 'toast') {
      notify.info(t('settings.developer.sampleToast'));
    } else if (activeKind === 'panel') {
      void confirmDialog({
        title: t('settings.developer.sampleDialogTitle'),
        body: t('settings.developer.sampleDialogBody'),
      });
    } else {
      triggerReplay();
    }
  };

  return (
    <section
      className={embedded ? 'mt-panel mt-panel--embedded' : 'mt-panel mt-panel--floating'}
      style={embedded ? undefined : { left: pos.x, top: pos.y }}
      aria-label={t('settings.developer.motionTitle')}
    >
      <header
        className="mt-head"
        onPointerDown={handleHeaderPointerDown}
        onPointerMove={handleHeaderPointerMove}
        onPointerUp={handleHeaderPointerUp}
      >
        <span className="mt-head__title">
          <SlidersHorizontal size={14} strokeWidth={1.75} />
          <span>{t('settings.developer.motionTitle')}</span>
          <span className="mt-head__badge">{isDevBuild ? 'DEV' : 'LAB'}</span>
        </span>
        {!embedded && (
          <IconButton
            icon={X}
            size="sm"
            label={t('common.close')}
            onClick={() => setPanelExpanded(false)}
          />
        )}
      </header>

      <div className="mt-bar">
        <div className="mt-tabs-scroll">
          <Segmented
            className="mt-tabs"
            value={activeKind}
            options={TAB_ITEMS.map((item) => ({ value: item.value, label: item.label }))}
            onChange={(k) => {
              setActiveKind(k);
              triggerReplay();
            }}
          />
        </div>
        <div className="mt-actions">
          <Segmented
            className="mt-speed-seg"
            value={String(playbackRate) as '1' | '0.25'}
            options={[
              { value: '1', label: '1×' },
              { value: '0.25', label: '0.25×' },
            ]}
            onChange={(v) => {
              setPlaybackRate(v === '0.25' ? 0.25 : 1);
              triggerReplay();
            }}
          />
          <Button size="sm" variant="secondary" icon={Play} onClick={triggerReplay}>
            {t('settings.developer.replay')}
          </Button>
          {(activeKind === 'toast' || activeKind === 'panel') && (
            <Button size="sm" variant="ghost" onClick={handleRealTest}>
              {t('settings.developer.liveTest')}
            </Button>
          )}
          <span className="mt-actions__spacer" />
          {modified && (
            <Button
              size="sm"
              variant="ghost"
              icon={RotateCcw}
              onClick={() => {
                resetKind(activeKind);
                triggerReplay();
              }}
            >
              {t('settings.developer.reset')}
            </Button>
          )}
        </div>
      </div>

      <div className="mt-body">
        <div className="mt-rows">
          {rows.map((row) => {
            const val = config[row.key];
            const def = MOTION_DEFAULTS[row.key];
            const displayVal = row.format
              ? row.format(val)
              : row.step < 1
                ? val.toFixed(2)
                : String(Math.round(val));
            return (
              <div key={row.key} className="mt-row">
                <span className="mt-row__label">{row.label}</span>
                <Slider
                  className="mt-slider"
                  value={val}
                  min={row.min}
                  max={row.max}
                  step={row.step}
                  defaultValue={def}
                  label={row.label}
                  onChange={(v) => setParam(row.key, v)}
                  onCommit={() => triggerReplay()}
                />
                <div className="mt-num">
                  {row.format ? (
                    <span>{displayVal}</span>
                  ) : (
                    <input
                      type="number"
                      min={row.min}
                      max={row.max}
                      step={row.step}
                      value={displayVal}
                      aria-label={row.label}
                      onChange={(e) => {
                        const n = parseFloat(e.target.value);
                        if (!Number.isNaN(n)) {
                          const clamped = Math.max(row.min, Math.min(row.max, n));
                          setParam(row.key, clamped);
                        }
                      }}
                      onBlur={() => triggerReplay()}
                    />
                  )}
                  <span className="mt-num__unit">{row.unit}</span>
                </div>
              </div>
            );
          })}
        </div>

        <CurveGraph kind={activeKind} config={config} playbackRate={playbackRate} />
        <ReplayStage kind={activeKind} replayTick={replayTick} />
      </div>

      <footer className="mt-foot">
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <Button
            size="sm"
            variant={
              (Object.keys(MOTION_MACOS_PRESET) as (keyof MotionConfig)[]).every(
                (k) => Math.abs(config[k] - MOTION_MACOS_PRESET[k]) <= 1e-4,
              )
                ? 'secondary'
                : 'ghost'
            }
            onClick={() => {
              applyPreset('macos');
              triggerReplay();
            }}
          >
            {t('settings.developer.presetMacos')}
          </Button>
          <Button
            size="sm"
            variant={
              (Object.keys(MOTION_EXPRESSIVE_PRESET) as (keyof MotionConfig)[]).every(
                (k) => Math.abs(config[k] - MOTION_EXPRESSIVE_PRESET[k]) <= 1e-4,
              )
                ? 'secondary'
                : 'ghost'
            }
            onClick={() => {
              applyPreset('expressive');
              triggerReplay();
            }}
          >
            {t('settings.developer.presetDefault')}
          </Button>
        </div>
        <Button size="sm" variant="primary" icon={copied ? Check : Copy} onClick={() => void handleCopy()}>
          {copied ? t('settings.developer.copiedTokens') : t('settings.developer.copyTokens')}
        </Button>
      </footer>
    </section>
  );
}
