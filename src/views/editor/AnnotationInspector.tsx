// 选中标注 / 编辑文字时的浮动深色检查器胶囊（参考 Paco 视频：松手即在标注上方优雅浮现，拖拽时自动隐去）。

import clsx from 'clsx';
import {
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUpToLine,
  Bold,
  ChevronDown,
  Copy,
  Ellipsis,
  Minus,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { AnnotationEngine } from '@/views/annotate/engine';
import {
  BRUSH_SIZES,
  COUNTER_SIZES,
  formatCounter,
  HIGHLIGHT_COLORS,
  HIGHLIGHT_WIDTHS,
  LINE_WIDTHS,
  PEN_WIDTHS,
  PRESET_COLORS,
  type Annotation,
  type ArrowStyle,
  type Dash,
  type Numbering,
  type TextStyle,
  type Tool,
  type ToolOptions,
} from '@/views/annotate/model';
import { annotationBounds } from '@/views/annotate/render';
import { ArrowStyleIcon, LoopArrowIcon, WaveWidthIcon } from '@/views/annotate/Toolbar';

type PopoverKind = 'color' | 'arrowStyle' | 'outlineColor' | 'more' | null;

const ARROW_STYLES: ArrowStyle[] = ['open', 'hollow', 'sticker', 'thin', 'thick', 'double', 'line'];
const WEIGHTS = ['thin', 'medium', 'thick'] as const;

interface AnnotationInspectorProps {
  engine: AnnotationEngine;
  annotation: Annotation | null;
  tool: Tool | null;
  options: ToolOptions;
  displayScale: number;
  stageWidth: number;
  stageHeight: number;
  /** 舞台四周可用留白（小图 / 窄图时允许浮动检查器柔和探出图片边界而不越出滚动视口） */
  outerPadX: number;
  outerPadY: number;
  /** 可见滚动视口在舞台中的偏移，用于保证浮动胶囊始终不越界 */
  scrollView: { left: number; top: number; width: number; height: number };
  hidden: boolean;
  onChange: (next: ToolOptions) => void;
}

export function AnnotationInspector({
  engine,
  annotation,
  tool,
  options,
  displayScale,
  stageWidth,
  stageHeight,
  outerPadX,
  outerPadY,
  scrollView,
  hidden,
  onChange,
}: AnnotationInspectorProps) {
  const { t } = useTranslation();
  const [openPop, setOpenPop] = useState<PopoverKind>(null);
  const pillRef = useRef<HTMLDivElement>(null);
  const [pillSize, setPillSize] = useState({ width: 248, height: 38 });

  const activeTextDraft = engine.text;
  const activeKind: Annotation['kind'] | null = activeTextDraft ? 'text' : (annotation?.kind ?? null);
  const activeId = activeTextDraft ? `text-draft:${activeTextDraft.editing ?? 'new'}` : (annotation?.id ?? null);

  // 切换选中对象或开始拖拽时关闭子浮层
  useEffect(() => {
    setOpenPop(null);
  }, [activeId, hidden]);

  useLayoutEffect(() => {
    const el = pillRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setPillSize((prev) =>
        Math.abs(prev.width - rect.width) < 1 && Math.abs(prev.height - rect.height) < 1
          ? prev
          : { width: rect.width, height: rect.height },
      );
    }
  }, [activeId, activeKind, options, openPop]);

  if (!activeKind || !tool || hidden) return null;

  // 计算目标标注在舞台 CSS 坐标系下的包围盒
  let boundsCss: { x: number; y: number; width: number; height: number } | null = null;
  if (activeTextDraft) {
    const sz = engine.textSize({ ...activeTextDraft, content: activeTextDraft.content || ' ' });
    boundsCss = {
      x: activeTextDraft.at.x / displayScale,
      y: activeTextDraft.at.y / displayScale,
      width: Math.max(40, sz.width / displayScale),
      height: Math.max(24, sz.height / displayScale),
    };
  } else if (annotation) {
    const b = annotationBounds(annotation);
    boundsCss = {
      x: b.x / displayScale,
      y: b.y / displayScale,
      width: b.width / displayScale,
      height: b.height / displayScale,
    };
  }
  if (!boundsCss) return null;

  const GAP = 14;
  const MARGIN = 10;
  // 允许浮动胶囊在窄图 / 顶边标注时利用画布四周的空白留白，同时严守滚动视口范围不被裁切
  const bleedX = Math.max(0, outerPadX - MARGIN);
  const bleedY = Math.max(0, outerPadY - MARGIN);
  const minX = scrollView.left - bleedX;
  const maxX = Math.min(stageWidth + bleedX, scrollView.left + scrollView.width + bleedX) - pillSize.width;
  const idealX = boundsCss.x + boundsCss.width / 2 - pillSize.width / 2;
  const left = maxX >= minX ? Math.max(minX, Math.min(maxX, idealX)) : (stageWidth - pillSize.width) / 2;

  const aboveY = boundsCss.y - pillSize.height - GAP;
  const belowY = boundsCss.y + boundsCss.height + GAP;
  const minTop = scrollView.top - bleedY;
  const maxBottom = Math.max(stageHeight + bleedY, scrollView.top + scrollView.height + bleedY);
  const placeBelow = aboveY < minTop && belowY + pillSize.height <= maxBottom;
  const top = placeBelow ? belowY : Math.max(minTop, aboveY);

  const set = <K extends Tool>(k: K, patch: Partial<ToolOptions[K]>) => {
    onChange({ ...options, [k]: { ...options[k], ...patch } });
  };

  const togglePop = (k: Exclude<PopoverKind, null>) => setOpenPop((cur) => (cur === k ? null : k));

  const currentColor = (() => {
    switch (tool) {
      case 'rect':
        return options.rect.color;
      case 'ellipse':
        return options.ellipse.color;
      case 'arrow':
        return options.arrow.color;
      case 'pen':
        return options.pen.color;
      case 'highlight':
        return options.highlight.shape === 'spotlight' ? null : options.highlight.color;
      case 'counter':
        return options.counter.color;
      case 'text':
        return options.text.color;
      case 'measure':
        return options.measure.color;
      default:
        return null;
    }
  })();

  const palette = tool === 'highlight' && options.highlight.shape !== 'magnifier' ? HIGHLIGHT_COLORS : PRESET_COLORS;

  const setColor = (c: string) => {
    switch (tool) {
      case 'rect':
      case 'ellipse':
      case 'arrow':
      case 'pen':
      case 'highlight':
      case 'counter':
      case 'text':
      case 'measure':
        set(tool, { color: c } as Partial<ToolOptions[typeof tool]>);
        break;
      default:
        break;
    }
  };

  const renderWaveWidths = (sizes: number[], current: number, onPick: (v: number) => void) => (
    <div className="ed-insp__group" role="group" aria-label={t('tools.lineWidth')}>
      {sizes.map((s, i) => {
        const active = Math.abs(current - s) < 0.75;
        return (
          <button
            key={s}
            type="button"
            className={clsx('ed-insp__btn', active && 'ed-insp__btn--active')}
            aria-label={`${t('tools.lineWidth')} ${s}`}
            aria-pressed={active}
            onClick={() => onPick(s)}
          >
            <WaveWidthIcon weight={WEIGHTS[i] ?? 'medium'} />
          </button>
        );
      })}
    </div>
  );

  return (
    <div
      ref={pillRef}
      data-keep-text-edit
      className="ed-insp"
      role="toolbar"
      aria-label={t('editor.inspector')}
      style={{ left, top }}
      onPointerDown={(e) => {
        e.stopPropagation();
        if ((e.target as HTMLElement).tagName !== 'INPUT') e.preventDefault();
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {/* 颜色圆点 + 下拉箭头 */}
      {currentColor && (
        <>
          <button
            type="button"
            className={clsx('ed-insp__color-trigger', openPop === 'color' && 'ed-insp__btn--open')}
            aria-label={t('tools.customColor')}
            aria-expanded={openPop === 'color'}
            onClick={() => togglePop('color')}
          >
            <span className="ed-insp__swatch" style={{ background: currentColor }} />
            <ChevronDown size={11} strokeWidth={2.2} aria-hidden="true" />
          </button>
          <span className="ed-insp__sep" role="separator" aria-orientation="vertical" />
        </>
      )}

      {/* 箭头专属：3 档波浪线宽 + 一键环形 + 样式下拉 */}
      {tool === 'arrow' && (
        <>
          {renderWaveWidths(LINE_WIDTHS, options.arrow.lineWidth, (v) => set('arrow', { lineWidth: v }))}
          <span className="ed-insp__sep" role="separator" aria-orientation="vertical" />
          <div className="ed-insp__group" role="group" aria-label={t('tools.arrow')}>
            <button
              type="button"
              className={clsx('ed-insp__btn ed-insp__btn--pill', options.arrow.lineShape === 'loop' && 'ed-insp__btn--active')}
              aria-label={t('tools.arrowLoop')}
              aria-pressed={options.arrow.lineShape === 'loop'}
              title={t('tools.arrowLoopHint')}
              onClick={() => set('arrow', { lineShape: options.arrow.lineShape === 'loop' ? 'straight' : 'loop' })}
            >
              <LoopArrowIcon size={15} />
              <span>{t('tools.arrowLoopShort')}</span>
            </button>
            <button
              type="button"
              className={clsx('ed-insp__btn ed-insp__btn--dropdown', openPop === 'arrowStyle' && 'ed-insp__btn--open')}
              aria-label={t('tools.arrowStyleMenu')}
              aria-expanded={openPop === 'arrowStyle'}
              title={t('tools.arrowStyleMenu')}
              onClick={() => togglePop('arrowStyle')}
            >
              <ArrowStyleIcon style={options.arrow.style} />
              <ChevronDown size={11} strokeWidth={2.2} aria-hidden="true" />
            </button>
          </div>
        </>
      )}

      {/* 文字专属：无级字号步进 + 加粗 + 普通/轮廓/底色 + 轮廓色快捷切换 */}
      {tool === 'text' && (
        <>
          <div className="ed-insp__group" role="group" aria-label={t('tools.fontSize')}>
            <button
              type="button"
              className="ed-insp__btn ed-insp__btn--step"
              aria-label={`${t('tools.fontSize')} -`}
              disabled={options.text.fontSize <= 10}
              onClick={() => set('text', { fontSize: Math.max(10, Math.round(options.text.fontSize - 2)) })}
            >
              <Minus size={12} strokeWidth={2.2} aria-hidden="true" />
            </button>
            <span className="ed-insp__size-val cn-numeric" title={t('tools.fontSize')}>
              {Math.round(options.text.fontSize)}
            </span>
            <button
              type="button"
              className="ed-insp__btn ed-insp__btn--step"
              aria-label={`${t('tools.fontSize')} +`}
              disabled={options.text.fontSize >= 96}
              onClick={() => set('text', { fontSize: Math.min(96, Math.round(options.text.fontSize + 2)) })}
            >
              <Plus size={12} strokeWidth={2.2} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={clsx('ed-insp__btn', options.text.bold && 'ed-insp__btn--active')}
              aria-label={t('tools.bold')}
              aria-pressed={options.text.bold}
              onClick={() => set('text', { bold: !options.text.bold })}
            >
              <Bold size={14} strokeWidth={2.2} aria-hidden="true" />
            </button>
          </div>
          <span className="ed-insp__sep" role="separator" aria-orientation="vertical" />
          <div className="ed-insp__group" role="group" aria-label={t('tools.textOutline')}>
            {(['plain', 'outline', 'fill'] as TextStyle[]).map((st) => (
              <button
                key={st}
                type="button"
                className={clsx('ed-insp__btn ed-insp__btn--pill', options.text.style === st && 'ed-insp__btn--active')}
                aria-pressed={options.text.style === st}
                onClick={() => set('text', { style: st })}
              >
                <span>{t(`tools.text${st[0]!.toUpperCase()}${st.slice(1)}`)}</span>
              </button>
            ))}
            {options.text.style === 'outline' && (
              <button
                type="button"
                className={clsx('ed-insp__color-trigger ed-insp__color-trigger--sm', openPop === 'outlineColor' && 'ed-insp__btn--open')}
                aria-label={t('tools.textOutlineColor')}
                aria-expanded={openPop === 'outlineColor'}
                title={t('tools.textOutlineColor')}
                onClick={() => togglePop('outlineColor')}
              >
                <span
                  className="ed-insp__swatch ed-insp__swatch--sm"
                  style={{
                    background:
                      (options.text.outlineColor || 'auto') === 'auto'
                        ? 'linear-gradient(135deg, #fff 50%, #1c1c1e 50%)'
                        : options.text.outlineColor,
                  }}
                />
              </button>
            )}
          </div>
        </>
      )}

      {/* 矩形 / 椭圆 */}
      {(tool === 'rect' || tool === 'ellipse') && (
        <>
          {!options[tool].filled && renderWaveWidths(LINE_WIDTHS, options[tool].lineWidth, (v) => set(tool, { lineWidth: v }))}
          <div className="ed-insp__group" role="group" aria-label={t('tools.filled')}>
            <button
              type="button"
              className={clsx('ed-insp__btn ed-insp__btn--pill', !options[tool].filled && 'ed-insp__btn--active')}
              aria-pressed={!options[tool].filled}
              onClick={() => set(tool, { filled: false })}
            >
              <span>{t('tools.outline')}</span>
            </button>
            <button
              type="button"
              className={clsx('ed-insp__btn ed-insp__btn--pill', options[tool].filled && 'ed-insp__btn--active')}
              aria-pressed={options[tool].filled}
              onClick={() => set(tool, { filled: true })}
            >
              <span>{t('tools.filled')}</span>
            </button>
          </div>
        </>
      )}

      {/* 画笔 */}
      {tool === 'pen' && renderWaveWidths(PEN_WIDTHS, options.pen.lineWidth, (v) => set('pen', { lineWidth: v }))}

      {/* 荧光笔 / 聚光灯 / 放大镜 */}
      {tool === 'highlight' &&
        (options.highlight.shape === 'spotlight' ? (
          <label className="ed-insp__slider" title={t('tools.spotlightDim')}>
            <input
              type="range"
              min={15}
              max={90}
              step={5}
              value={Math.round(options.highlight.dim * 100)}
              aria-label={t('tools.spotlightDim')}
              onChange={(e) => set('highlight', { dim: Number(e.currentTarget.value) / 100 })}
            />
            <span className="cn-numeric">{Math.round(options.highlight.dim * 100)}%</span>
          </label>
        ) : options.highlight.shape === 'brush' ? (
          renderWaveWidths(HIGHLIGHT_WIDTHS, options.highlight.lineWidth, (v) => set('highlight', { lineWidth: v }))
        ) : null)}

      {/* 序号 */}
      {tool === 'counter' && (
        <>
          <div className="ed-insp__group" role="group" aria-label={t('tools.counterSize')}>
            {COUNTER_SIZES.map((s, i) => (
              <button
                key={s}
                type="button"
                className={clsx('ed-insp__btn', Math.abs(options.counter.size - s) < 1 && 'ed-insp__btn--active')}
                aria-pressed={Math.abs(options.counter.size - s) < 1}
                onClick={() => set('counter', { size: s })}
              >
                <span className="ed-insp__dot" style={{ width: 6 + i * 3, height: 6 + i * 3 }} />
              </button>
            ))}
          </div>
          <span className="ed-insp__sep" role="separator" aria-orientation="vertical" />
          <div className="ed-insp__group">
            {(['arabic', 'chinese', 'letter', 'roman'] as Numbering[]).map((n) => (
              <button
                key={n}
                type="button"
                className={clsx('ed-insp__btn ed-insp__btn--pill', options.counter.numbering === n && 'ed-insp__btn--active')}
                aria-pressed={options.counter.numbering === n}
                onClick={() => set('counter', { numbering: n })}
              >
                <span>{formatCounter(n === 'roman' ? 4 : 1, n)}</span>
              </button>
            ))}
          </div>
        </>
      )}

      {/* 马赛克矩形 */}
      {tool === 'mosaic' && (
        <>
          <div className="ed-insp__group">
            <button
              type="button"
              className={clsx('ed-insp__btn ed-insp__btn--pill', options.mosaic.mode === 'pixelate' && 'ed-insp__btn--active')}
              aria-pressed={options.mosaic.mode === 'pixelate'}
              onClick={() => set('mosaic', { mode: 'pixelate' })}
            >
              <span>{t('tools.pixelate')}</span>
            </button>
            <button
              type="button"
              className={clsx('ed-insp__btn ed-insp__btn--pill', options.mosaic.mode === 'blur' && 'ed-insp__btn--active')}
              aria-pressed={options.mosaic.mode === 'blur'}
              onClick={() => set('mosaic', { mode: 'blur' })}
            >
              <span>{t('tools.blur')}</span>
            </button>
          </div>
          <span className="ed-insp__sep" role="separator" aria-orientation="vertical" />
          {renderWaveWidths(BRUSH_SIZES, options.mosaic.brushSize, (v) => set('mosaic', { brushSize: v }))}
        </>
      )}

      {/* 测量 */}
      {tool === 'measure' && (
        renderWaveWidths([1, 2, 4], options.measure.lineWidth, (v) => set('measure', { lineWidth: v }))
      )}

      {/* 更多动作（•••）：仅在选中已有标注时显示 */}
      {annotation && !activeTextDraft && (
        <>
          <span className="ed-insp__sep" role="separator" aria-orientation="vertical" />
          <button
            type="button"
            className={clsx('ed-insp__btn', openPop === 'more' && 'ed-insp__btn--open')}
            aria-label={t('editor.moreActions')}
            aria-expanded={openPop === 'more'}
            onClick={() => togglePop('more')}
          >
            <Ellipsis size={15} strokeWidth={2} aria-hidden="true" />
          </button>
        </>
      )}

      {/* ── 子浮层：颜色面板 ── */}
      {openPop === 'color' && currentColor && (
        <div className={clsx('ed-insp__pop ed-insp__pop--colors', placeBelow && 'ed-insp__pop--up')}>
          {palette.map((c) => (
            <button
              key={c}
              type="button"
              className={clsx('ed-insp__citem', c.toUpperCase() === currentColor.toUpperCase() && 'ed-insp__citem--active')}
              style={{ background: c }}
              aria-label={c}
              onClick={() => {
                setColor(c);
                setOpenPop(null);
              }}
            />
          ))}
          <label className="ed-insp__citem ed-insp__citem--custom" title={t('tools.customColor')}>
            <input type="color" value={currentColor} onChange={(e) => setColor(e.target.value.toUpperCase())} />
          </label>
        </div>
      )}

      {/* ── 子浮层：文字轮廓色 ── */}
      {openPop === 'outlineColor' && tool === 'text' && (
        <div className={clsx('ed-insp__pop ed-insp__pop--colors', placeBelow && 'ed-insp__pop--up')}>
          {[
            { id: 'auto', bg: 'linear-gradient(135deg, #fff 50%, #1c1c1e 50%)', label: t('tools.outlineAuto') },
            { id: '#FFFFFF', bg: '#FFFFFF', label: t('tools.outlineWhite') },
            { id: '#1C1C1E', bg: '#1C1C1E', label: t('tools.outlineBlack') },
            { id: '#FFCC00', bg: '#FFCC00', label: '#FFCC00' },
            { id: '#007AFF', bg: '#007AFF', label: '#007AFF' },
          ].map((oc) => (
            <button
              key={oc.id}
              type="button"
              className={clsx('ed-insp__citem', (options.text.outlineColor || 'auto') === oc.id && 'ed-insp__citem--active')}
              style={{ background: oc.bg }}
              aria-label={oc.label}
              title={oc.label}
              onClick={() => {
                set('text', { outlineColor: oc.id });
                setOpenPop(null);
              }}
            />
          ))}
        </div>
      )}

      {/* ── 子浮层：箭头样式 / 线型 / 轮廓 ── */}
      {openPop === 'arrowStyle' && tool === 'arrow' && (
        <div className={clsx('ed-insp__pop ed-insp__pop--panel', placeBelow && 'ed-insp__pop--up')}>
          <div className="ed-insp__pop-label">{t('tools.arrowStyleMenu')}</div>
          <div className="ed-insp__pop-grid">
            {ARROW_STYLES.map((st) => (
              <button
                key={st}
                type="button"
                className={clsx('ed-insp__choice', options.arrow.style === st && 'ed-insp__choice--active')}
                title={t(`tools.arrow${st[0]!.toUpperCase()}${st.slice(1)}`)}
                aria-label={t(`tools.arrow${st[0]!.toUpperCase()}${st.slice(1)}`)}
                aria-pressed={options.arrow.style === st}
                onClick={() => set('arrow', { style: st })}
              >
                <ArrowStyleIcon style={st} />
              </button>
            ))}
          </div>
          <div className="ed-insp__pop-row">
            {(['solid', 'dashed', 'dotted'] as Dash[]).map((d) => (
              <button
                key={d}
                type="button"
                disabled={options.arrow.style === 'thick' || options.arrow.style === 'sticker'}
                className={clsx('ed-insp__chip', options.arrow.dash === d && 'ed-insp__chip--active')}
                aria-pressed={options.arrow.dash === d}
                onClick={() => set('arrow', { dash: d })}
              >
                {t(`tools.dash${d[0]!.toUpperCase()}${d.slice(1)}`)}
              </button>
            ))}
          </div>
          {options.arrow.style !== 'sticker' && (
            <button
              type="button"
              className={clsx('ed-insp__menu-item', options.arrow.outline && 'ed-insp__menu-item--checked')}
              aria-pressed={options.arrow.outline}
              onClick={() => set('arrow', { outline: !options.arrow.outline })}
            >
              <span>{t('tools.arrowOutline')}</span>
              <span className="ed-insp__toggle-dot" data-on={options.arrow.outline || undefined} />
            </button>
          )}
        </div>
      )}

      {/* ── 子浮层：更多动作 ── */}
      {openPop === 'more' && annotation && (
        <div className={clsx('ed-insp__pop ed-insp__pop--menu', placeBelow && 'ed-insp__pop--up')}>
          {annotation.kind === 'text' && (
            <button
              type="button"
              className="ed-insp__menu-item"
              onClick={() => {
                setOpenPop(null);
                engine.editText(annotation.id);
              }}
            >
              <Pencil size={13} aria-hidden="true" />
              <span>{t('editor.editText')}</span>
            </button>
          )}
          {annotation.kind === 'arrow' && annotation.curve && (
            <button
              type="button"
              className="ed-insp__menu-item"
              onClick={() => {
                engine.resetSelectedArrowCurve();
                setOpenPop(null);
              }}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>{t('tools.arrowResetCurve')}</span>
            </button>
          )}
          {annotation.kind === 'arrow' && (
            <button
              type="button"
              className="ed-insp__menu-item"
              onClick={() => {
                engine.flipSelectedArrow();
                setOpenPop(null);
              }}
            >
              <ArrowLeftRight size={13} aria-hidden="true" />
              <span>{t('tools.arrowFlip')}</span>
            </button>
          )}
          <button
            type="button"
            className="ed-insp__menu-item"
            onClick={() => {
              engine.duplicateSelected();
              setOpenPop(null);
            }}
          >
            <Copy size={13} aria-hidden="true" />
            <span>{t('editor.duplicate')}</span>
            <kbd>Ctrl+D</kbd>
          </button>
          <button
            type="button"
            className="ed-insp__menu-item"
            onClick={() => {
              engine.reorderSelected('top');
              setOpenPop(null);
            }}
          >
            <ArrowUpToLine size={13} aria-hidden="true" />
            <span>{t('editor.bringFront')}</span>
          </button>
          <button
            type="button"
            className="ed-insp__menu-item"
            onClick={() => {
              engine.reorderSelected('bottom');
              setOpenPop(null);
            }}
          >
            <ArrowDownToLine size={13} aria-hidden="true" />
            <span>{t('editor.sendBack')}</span>
          </button>
          <div className="ed-insp__menu-sep" />
          <button
            type="button"
            className="ed-insp__menu-item ed-insp__menu-item--danger"
            onClick={() => {
              engine.deleteSelected();
              setOpenPop(null);
            }}
          >
            <Trash2 size={13} aria-hidden="true" />
            <span>{t('common.delete')}</span>
            <kbd>Del</kbd>
          </button>
        </div>
      )}
    </div>
  );
}
