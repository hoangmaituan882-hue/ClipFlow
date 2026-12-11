// 交互式时间范围刷选柱状图 + 87 键 ANSI TKL 物理实体热力键盘 + 底部三联仪表瓷砖（精准复刻参考图 1 右卡）。
// 可回退动效与交互升级：
// - 拖拽刷选框时零延迟 1:1 跟随（data-dragging="true"），点按单柱选择/再次点击取消或点重置时平滑滑回全区间；
// - 键帽悬停快速抬起（110ms）与弹簧柔和回落（220ms）不对称手感，且完全可打断回退；
// - React.memo 隔离渲染，高频心跳脉动仅局部更新本卡片。

import { Check, Flame, Keyboard, RotateCcw, X } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { InputKeyStat, InputReport, KeyboardLayoutPreset } from '@/lib/types';
import { ZhHeading } from '@/lib/typography';

import { DigitPopNumber } from './DigitPopNumber';
import { SlidingTabs } from './SlidingTabs';
import {
  calcDeltaPercent,
  comboToKeyCodes,
  getKeyboardLayout,
  heatLevel,
  keyDisplayName,
  keyShortBadge,
  type HeatScaleMode,
} from './tklLayout';

interface KeyboardHeatmapCardProps {
  report: InputReport;
  layoutPreset?: KeyboardLayoutPreset;
  brushStart: string | null;
  brushEnd: string | null;
  onBrushChange: (start: string | null, end: string | null) => void;
  selectedKeyCode: string | null;
  onSelectKey: (keyCode: string | null) => void;
  selectedAppName: string | null;
  onClearApp: () => void;
  pulseKeys: Set<string>;
  hoveredCombo: string | null;
}

type DragKind = 'left' | 'right' | 'move' | 'select';

export const KeyboardHeatmapCard = memo(function KeyboardHeatmapCard({
  report,
  layoutPreset = 'tkl87',
  brushStart,
  brushEnd,
  onBrushChange,
  selectedKeyCode,
  onSelectKey,
  selectedAppName,
  onClearApp,
  pulseKeys,
  hoveredCombo,
}: KeyboardHeatmapCardProps) {
  const { t } = useTranslation();
  const [scaleMode, setScaleMode] = useState<HeatScaleMode>('log');
  const [chordSpotlight, setChordSpotlight] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  const [keyTip, setKeyTip] = useState<{
    show: boolean;
    code: string;
    x: number;
    y: number;
    snap: boolean;
  }>({ show: false, code: '', x: 0, y: 0, snap: true });

  const [barTip, setBarTip] = useState<{
    show: boolean;
    idx: number;
    x: number;
    snap: boolean;
  }>({ show: false, idx: 0, x: 0, snap: true });

  const [livePressed, setLivePressed] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const isEditable = (target: EventTarget | null) =>
      target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    const onDown = (e: KeyboardEvent) => {
      if (isEditable(e.target)) return;
      setLivePressed((prev) => {
        if (prev.has(e.code)) return prev;
        const next = new Set(prev);
        next.add(e.code);
        return next;
      });
    };
    const onUp = (e: KeyboardEvent) => {
      setLivePressed((prev) => {
        if (!prev.has(e.code)) return prev;
        const next = new Set(prev);
        next.delete(e.code);
        return next;
      });
    };
    const onBlur = () => setLivePressed(new Set());
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  const keyboardLayout = useMemo(() => getKeyboardLayout(layoutPreset), [layoutPreset]);

  const timeline = report.timeline;
  const n = timeline.length;

  const resolvedRange = useMemo<[number, number]>(() => {
    if (n === 0) return [0, 0];
    if (!brushStart || !brushEnd) return [0, n - 1];
    const s = timeline.findIndex((b) => b.id >= brushStart);
    let e = n - 1;
    for (let i = n - 1; i >= 0; i -= 1) {
      const bucket = timeline[i];
      if (bucket && bucket.id <= brushEnd) {
        e = i;
        break;
      }
    }
    const startIdx = s === -1 ? 0 : Math.min(s, e);
    return [startIdx, Math.max(startIdx, e)];
  }, [timeline, n, brushStart, brushEnd]);

  const [draftRange, setDraftRange] = useState<[number, number] | null>(null);
  const activeRange = draftRange ?? resolvedRange;
  const isBrushed = n > 1 && (activeRange[0] > 0 || activeRange[1] < n - 1);

  const chartRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    kind: DragKind;
    originX: number;
    origStart: number;
    origEnd: number;
    clickedBucketId: string | null;
    latestRange: [number, number];
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    setDraftRange(null);
  }, [brushStart, brushEnd, report.range, report.startDay]);

  // 单击某根柱子可快速聚焦该时段，再次点击平滑回退到全区间
  const handleBarClick = (bucketId: string) => {
    if (n <= 1) return;
    if (brushStart === bucketId && brushEnd === bucketId) {
      onBrushChange(null, null);
    } else {
      onBrushChange(bucketId, bucketId);
    }
  };

  const beginDrag = (
    kind: DragKind,
    e: React.PointerEvent,
    barIdx?: number,
    clickedBucketId?: string,
  ) => {
    if (n <= 1 || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const startIdx = kind === 'select' && barIdx !== undefined ? barIdx : activeRange[0];
    const endIdx = kind === 'select' && barIdx !== undefined ? barIdx : activeRange[1];
    dragRef.current = {
      kind,
      originX: e.clientX,
      origStart: startIdx,
      origEnd: endIdx,
      clickedBucketId: clickedBucketId ?? null,
      latestRange: [startIdx, endIdx],
      moved: false,
    };
    if (kind === 'left' || kind === 'right') {
      setIsDragging(true);
      setBarTip((prev) => (prev.show ? { ...prev, show: false } : prev));
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    const rect = chartRef.current?.getBoundingClientRect();
    if (!d || !rect || rect.width <= 0 || n <= 1) return;
    if (!d.moved && Math.abs(e.clientX - d.originX) <= 4) {
      return;
    }
    if (!d.moved) {
      d.moved = true;
      setIsDragging(true);
      setBarTip((prev) => (prev.show ? { ...prev, show: false } : prev));
    }
    const colWidth = rect.width / n;
    let nextS = d.origStart;
    let nextE = d.origEnd;
    if (d.kind === 'select') {
      const curIdx = Math.max(0, Math.min(n - 1, Math.floor((e.clientX - rect.left) / colWidth)));
      nextS = Math.min(d.origStart, curIdx);
      nextE = Math.max(d.origStart, curIdx);
    } else {
      const deltaCols = Math.round((e.clientX - d.originX) / colWidth);
      if (d.kind === 'left') {
        nextS = Math.max(0, Math.min(d.origEnd, d.origStart + deltaCols));
      } else if (d.kind === 'right') {
        nextE = Math.min(n - 1, Math.max(d.origStart, d.origEnd + deltaCols));
      } else {
        const span = d.origEnd - d.origStart;
        nextS = Math.max(0, Math.min(n - 1 - span, d.origStart + deltaCols));
        nextE = nextS + span;
      }
    }
    d.latestRange = [nextS, nextE];
    setDraftRange([nextS, nextE]);
  };

  const endDrag = () => {
    const d = dragRef.current;
    if (!d) return;
    dragRef.current = null;
    setIsDragging(false);
    if (!d.moved) {
      setDraftRange(null);
      if (d.clickedBucketId) {
        handleBarClick(d.clickedBucketId);
      }
      return;
    }
    if (n <= 1) {
      setDraftRange(null);
      return;
    }
    const [s, e] = d.latestRange;
    if (s <= 0 && e >= n - 1) {
      onBrushChange(null, null);
    } else {
      onBrushChange(timeline[s]?.id ?? null, timeline[e]?.id ?? null);
    }
  };

  const keyMap = useMemo(() => {
    const map = new Map<string, InputKeyStat>();
    for (const k of report.keys) {
      map.set(k.keyCode, k);
    }
    return map;
  }, [report.keys]);

  const spotlightCodes = useMemo(() => {
    if (hoveredCombo) {
      return new Set(comboToKeyCodes(hoveredCombo));
    }
    if (chordSpotlight) {
      const set = new Set<string>();
      for (const c of report.combos.slice(0, 10)) {
        for (const code of comboToKeyCodes(c.combo)) {
          set.add(code);
        }
      }
      return set;
    }
    return null;
  }, [hoveredCombo, chordSpotlight, report.combos]);

  const maxKeyCount = useMemo(
    () => report.keys.reduce((m, k) => Math.max(m, k.count), 0),
    [report.keys],
  );
  const maxBarKeys = useMemo(
    () => Math.max(1, ...timeline.map((b) => b.keystrokes)),
    [timeline],
  );

  const brushPreviewKeys = useMemo(() => {
    if (!draftRange) return report.totalKeystrokes;
    let sum = 0;
    for (let i = draftRange[0]; i <= draftRange[1]; i += 1) {
      sum += timeline[i]?.keystrokes ?? 0;
    }
    return sum;
  }, [draftRange, report.totalKeystrokes, timeline]);

  const deltaPct = calcDeltaPercent(report.totalKeystrokes, report.prevKeystrokes);
  const topKey = report.keys[0] ?? null;
  const activeMins = report.totalActiveSecs / 60;
  const avgKpm = activeMins >= 1 ? Math.round(report.totalKeystrokes / activeMins) : 0;
  const backspacePct =
    report.totalKeystrokes > 0
      ? ((report.backspaceCount / report.totalKeystrokes) * 100).toFixed(1)
      : '0.0';

  const hoveredStat = keyTip.code ? keyMap.get(keyTip.code) : undefined;
  const hoveredShare =
    hoveredStat && report.totalKeystrokes > 0
      ? ((hoveredStat.count / report.totalKeystrokes) * 100).toFixed(1)
      : '0.0';

  const kbdWrapRef = useRef<HTMLDivElement | null>(null);

  const handleKeyHover = (code: string, e: React.MouseEvent<HTMLButtonElement>) => {
    const wrap = kbdWrapRef.current?.getBoundingClientRect();
    const btn = e.currentTarget.getBoundingClientRect();
    if (!wrap) return;
    const rawX = btn.left - wrap.left + btn.width / 2;
    const clampedX = Math.max(100, Math.min(rawX, wrap.width - 100));
    const y = btn.top - wrap.top;
    setKeyTip((prev) => ({
      show: true,
      code,
      x: clampedX,
      y,
      snap: !prev.show,
    }));
  };

  const handleBarHover = (idx: number, e: React.MouseEvent<HTMLButtonElement>) => {
    if (dragRef.current) return;
    const wrap = chartRef.current?.getBoundingClientRect();
    const col = e.currentTarget.getBoundingClientRect();
    if (!wrap) return;
    const rawX = col.left - wrap.left + col.width / 2;
    const clampedX = Math.max(76, Math.min(rawX, wrap.width - 76));
    setBarTip((prev) => ({
      show: true,
      idx,
      x: clampedX,
      snap: !prev.show,
    }));
  };

  const brushLeftPct = n > 0 ? (activeRange[0] / n) * 100 : 0;
  const brushWidthPct = n > 0 ? ((activeRange[1] - activeRange[0] + 1) / n) * 100 : 100;
  const hoveredBar = timeline[barTip.idx];

  return (
    <section className="is-card is-kbd-card is-stagger-card" style={{ '--is-card-i': 1 } as React.CSSProperties}>
      <header className="is-card__head is-card__head--between">
        <div className="is-card__head-left">
          <span className="is-card__icon" aria-hidden="true">
            <Keyboard size={15} strokeWidth={1.7} />
          </span>
          <div className="is-card__titles">
            <ZhHeading as="h2" className="is-card__title">{t('inputStats.keyboardTitle')}</ZhHeading>
            <p className="is-card__sub">{t('inputStats.keyboardSub')}</p>
          </div>
        </div>

        <div className="is-card__head-right">
          {selectedAppName && (
            <button type="button" className="is-filter-chip" onClick={onClearApp}>
              <span className="is-filter-chip__dot" />
              <span>{selectedAppName}</span>
              <X size={11} strokeWidth={2.2} />
            </button>
          )}
          {selectedKeyCode && (
            <button
              type="button"
              className="is-filter-chip is-filter-chip--key"
              onClick={() => onSelectKey(null)}
            >
              <span>{keyDisplayName(selectedKeyCode)}</span>
              <X size={11} strokeWidth={2.2} />
            </button>
          )}
          <SlidingTabs<HeatScaleMode>
            size="sm"
            value={scaleMode}
            onChange={setScaleMode}
            ariaLabel={t('inputStats.scaleMode')}
            options={[
              { id: 'log', label: t('inputStats.scaleLog') },
              { id: 'linear', label: t('inputStats.scaleLinear') },
            ]}
          />
        </div>
      </header>

      <div className="is-hero-row is-hero-row--spaced">
        <div className="is-hero-value cn-numeric">
          <DigitPopNumber value={brushPreviewKeys.toLocaleString()} />
          <span className="is-hero-unit">{t('inputStats.unitKeysShort')}</span>
        </div>
        <div className="is-hero-meta">
          {deltaPct !== null && !isBrushed && (
            <span className="is-delta" data-neg={deltaPct < 0}>
              {deltaPct >= 0 ? `+${deltaPct}%` : `${deltaPct}%`}
            </span>
          )}
          <span className="is-hero-compare">
            {isBrushed && timeline[activeRange[0]] && timeline[activeRange[1]]
              ? `${timeline[activeRange[0]]?.label ?? ''} – ${timeline[activeRange[1]]?.label ?? ''}`
              : report.range === 'day'
                ? report.startDay
                : `${report.startDay} → ${report.endDay}`}
          </span>
        </div>
      </div>

      {/* 交互式范围刷选柱状图：支持拖手柄缩放、拖框平移、单击聚焦单时段、双击平滑回退全区间 */}
      <div className="is-brush-section">
        <div
          ref={chartRef}
          className="is-brush-chart"
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onMouseLeave={() => setBarTip((prev) => ({ ...prev, show: false }))}
          onDoubleClick={() => onBrushChange(null, null)}
        >
          <div
            className="is-float-tip is-float-tip--bar"
            data-show={barTip.show && !!hoveredBar && !isDragging}
            data-snap={barTip.snap}
            style={{ '--tip-x': `${barTip.x}px`, '--tip-y': '0px' } as React.CSSProperties}
            aria-hidden={!barTip.show}
          >
            {hoveredBar && (
              <>
                <span className="is-float-tip__label cn-numeric">{hoveredBar.label}</span>
                <strong className="cn-numeric">
                  {hoveredBar.keystrokes.toLocaleString()} {t('inputStats.unitKeysShort')}
                </strong>
                {hoveredBar.topAppName && (
                  <span className="is-float-tip__app">{hoveredBar.topAppName}</span>
                )}
              </>
            )}
          </div>

          <div className="is-brush-bars">
            {timeline.map((bucket, idx) => {
              const inside = idx >= activeRange[0] && idx <= activeRange[1];
              const hovered = barTip.show && barTip.idx === idx;
              const heightPct =
                bucket.keystrokes <= 0
                  ? 5
                  : Math.max(10, Math.round((bucket.keystrokes / maxBarKeys) * 100));
              return (
                <button
                  key={bucket.id}
                  type="button"
                  className="is-brush-col"
                  data-pan={isBrushed && inside}
                  onMouseEnter={(e) => handleBarHover(idx, e)}
                  onPointerDown={(e) =>
                    beginDrag(isBrushed && inside ? 'move' : 'select', e, idx, bucket.id)
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleBarClick(bucket.id);
                    }
                  }}
                  aria-label={`${bucket.label}: ${bucket.keystrokes}`}
                >
                  <span
                    className="is-brush-bar"
                    data-in={inside}
                    data-hovered={hovered}
                    data-empty={bucket.keystrokes === 0}
                    style={{ height: `${heightPct}%` }}
                  />
                </button>
              );
            })}
          </div>

          {n > 1 && (
            <div
              className="is-brush-window"
              data-brushed={isBrushed}
              data-dragging={isDragging}
              style={{
                left: `${brushLeftPct}%`,
                width: `${brushWidthPct}%`,
              }}
            >
              <button
                type="button"
                className="is-brush-handle is-brush-handle--left"
                aria-label={t('inputStats.brushLeft')}
                onPointerDown={(e) => beginDrag('left', e)}
              >
                <span />
                <span />
              </button>
              <button
                type="button"
                className="is-brush-handle is-brush-handle--right"
                aria-label={t('inputStats.brushRight')}
                onPointerDown={(e) => beginDrag('right', e)}
              >
                <span />
                <span />
              </button>
            </div>
          )}
        </div>

        <div className="is-brush-axis cn-numeric">
          <span>{timeline[0]?.label ?? ''}</span>
          <span className="is-brush-axis__mid">
            {isBrushed ? (
              <button
                type="button"
                className="is-brush-reset"
                onClick={() => onBrushChange(null, null)}
              >
                <RotateCcw size={10} strokeWidth={2} />
                {timeline[activeRange[0]]?.label} – {timeline[activeRange[1]]?.label} ·{' '}
                {brushPreviewKeys.toLocaleString()} {t('inputStats.unitKeysShort')}
              </button>
            ) : (
              <span>{t('inputStats.brushDragTip')}</span>
            )}
          </span>
          <span>{timeline[n - 1]?.label ?? ''}</span>
        </div>
      </div>

      {/* 物理实体热力键盘（自动跟随设置中的 87 TKL / 75% / 65% / 104 配列） */}
      <div
        ref={kbdWrapRef}
        className="is-tkl-wrap"
        style={{ '--is-kbd-cols': keyboardLayout.gridColumns } as React.CSSProperties}
        onMouseLeave={() => setKeyTip((prev) => ({ ...prev, show: false }))}
      >
        <div className="is-tkl-board" role="group" aria-label={t('inputStats.keyboardTitle')}>
          {keyboardLayout.rows.map((row, rowIdx) => (
            <div
              key={rowIdx}
              className="is-tkl-row"
              data-fn-row={rowIdx === 0 && keyboardLayout.preset !== 'compact65'}
            >
              {row.map((slot, slotIdx) => {
                const span = Math.round(slot.u * 4);
                if (slot.kind === 'spacer') {
                  return (
                    <div
                      key={`sp-${rowIdx}-${slotIdx}`}
                      className="is-tkl-spacer"
                      style={{ gridColumn: `span ${span}` }}
                      aria-hidden="true"
                    />
                  );
                }
                const stat = keyMap.get(slot.code);
                const count = stat?.count ?? 0;
                const level = heatLevel(count, maxKeyCount, scaleMode);
                const selected = selectedKeyCode === slot.code;
                const pulsing = pulseKeys.has(slot.code);
                const pressed = livePressed.has(slot.code);
                const inSpotlight = spotlightCodes ? spotlightCodes.has(slot.code) : null;
                return (
                  <button
                    key={slot.code}
                    type="button"
                    className="is-keycap"
                    data-heat={level}
                    data-selected={selected}
                    data-pulse={pulsing}
                    data-pressed={pressed}
                    data-spot={inSpotlight === null ? undefined : inSpotlight ? 'hit' : 'dim'}
                    data-compact={slot.compact ?? false}
                    style={{ gridColumn: `span ${span}` }}
                    onMouseEnter={(e) => handleKeyHover(slot.code, e)}
                    onClick={() => onSelectKey(selected ? null : slot.code)}
                  >
                    <span className="is-keycap__label">{slot.label}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>

        <div
          className="is-key-tooltip"
          data-show={keyTip.show && !!keyTip.code}
          data-snap={keyTip.snap}
          style={
            {
              '--tip-x': `${keyTip.x}px`,
              '--tip-y': `${keyTip.y}px`,
            } as React.CSSProperties
          }
          aria-hidden={!keyTip.show}
        >
          {keyTip.code && (
            <>
              <div className="is-key-tooltip__head">
                <span className="is-key-tooltip__cap">{keyDisplayName(keyTip.code)}</span>
                <span className="is-key-tooltip__count cn-numeric">
                  {(hoveredStat?.count ?? 0).toLocaleString()} {t('inputStats.unitKeysShort')}
                </span>
                <span className="is-key-tooltip__pct cn-numeric">{hoveredShare}%</span>
              </div>
              {hoveredStat && hoveredStat.topApps.length > 0 ? (
                <div className="is-key-tooltip__apps">
                  {hoveredStat.topApps.slice(0, 3).map((a) => (
                    <div key={a.appId} className="is-key-tooltip__app">
                      <span className="is-key-tooltip__appname">{a.appName}</span>
                      <span className="is-key-tooltip__appcnt cn-numeric">
                        {a.count.toLocaleString()}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="is-key-tooltip__empty">{t('inputStats.keyUnused')}</div>
              )}
            </>
          )}
        </div>
      </div>

      <div className="is-legend-row">
        <div className="is-legend-scale">
          <span>{t('inputStats.fewer')}</span>
          <span className="is-legend-swatches" aria-hidden="true">
            {[0, 1, 2, 3, 4].map((lv) => (
              <i key={lv} className="is-legend-swatch" data-heat={lv} />
            ))}
          </span>
          <span>{t('inputStats.more')}</span>
          <span className="is-legend-dot">·</span>
          <span className="cn-numeric">
            {t('inputStats.backspaceRate')} <strong>{backspacePct}%</strong>
          </span>
        </div>

        <button
          type="button"
          className="is-chord-check"
          role="checkbox"
          aria-checked={chordSpotlight}
          data-checked={chordSpotlight}
          onClick={() => setChordSpotlight((v) => !v)}
        >
          <span className="is-chord-check__box" aria-hidden="true">
            {chordSpotlight && <Check size={9} strokeWidth={3} />}
          </span>
          <span>{t('inputStats.spotlightChords')}</span>
        </button>
      </div>

      <div className="is-mini-tiles">
        <div className="is-mini-tile">
          <span className="is-mini-tile__label">{t('inputStats.avgSpeed')}</span>
          <span className="is-mini-tile__val cn-numeric">
            <DigitPopNumber value={avgKpm > 0 ? avgKpm : '--'} />
            <small>{t('inputStats.kpmUnit')}</small>
          </span>
        </div>
        <div className="is-mini-tile">
          <span className="is-mini-tile__label">{t('inputStats.mostUsedKey')}</span>
          <span className="is-mini-tile__val cn-numeric">
            {topKey ? (
              <>
                <kbd className="is-inline-kbd">{keyShortBadge(topKey.keyCode)}</kbd>
                <small>{topKey.count.toLocaleString()}</small>
              </>
            ) : (
              '--'
            )}
          </span>
        </div>
        <div className="is-mini-tile">
          <span className="is-mini-tile__label">{t('inputStats.streak')}</span>
          <span className="is-mini-tile__val cn-numeric">
            <Flame size={13} strokeWidth={2} className="is-mini-tile__flame" />
            <DigitPopNumber value={report.streakDays} />
            <small>{t('inputStats.daysUnit')}</small>
          </span>
        </div>
      </div>
    </section>
  );
});
