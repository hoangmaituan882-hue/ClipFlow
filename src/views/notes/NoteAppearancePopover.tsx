import { Check, Copy, ClipboardPaste, Plus, RotateCcw, Sparkles, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { NoteAppearance, NoteColor, NotePresetColor } from '@/lib/types';

import {
  loadCopiedNoteStyle,
  paperOf,
  paperStyle,
  patterns,
  resolveNoteTypography,
  saveCopiedNoteStyle,
  withPaperPattern,
  withTypographyPatch,
  type Pattern,
} from './notePaper';
import {
  isHexColor,
  NOTE_FONT_PRESETS,
  NOTE_WEIGHT_PRESETS,
  paletteOf,
  PAPER_PRESETS,
} from './noteTheme';

export interface NoteStyleDraft {
  color: NoteColor;
  font: string;
  appearance: NoteAppearance;
}

export interface NoteAppearancePopoverProps {
  open: boolean;
  value: NoteStyleDraft;
  globalFontSize: number;
  globalFontWeight: number;
  paletteChoices: NoteColor[];
  onPreviewChange: (draft: NoteStyleDraft) => void;
  onApply: (draft: NoteStyleDraft) => Promise<void> | void;
  onCancel: () => void;
  onSetAsDefault: (draft: NoteStyleDraft) => Promise<void> | void;
  onPickingColorChange?: (picking: boolean) => void;
  /** 可选扩展槽位（P2 贴纸选择区直接挂载于此） */
  extraSection?: React.ReactNode;
}

export function NoteAppearancePopover({
  open,
  value,
  globalFontSize,
  globalFontWeight,
  paletteChoices,
  onPreviewChange,
  onApply,
  onCancel,
  onSetAsDefault,
  onPickingColorChange,
  extraSection,
}: NoteAppearancePopoverProps) {
  const { t } = useTranslation();
  const [hasCopied, setHasCopied] = useState(false);
  const [copiedJustNow, setCopiedJustNow] = useState(false);
  const [defaultSaved, setDefaultSaved] = useState(false);

  useEffect(() => {
    if (!open) return;
    setHasCopied(Boolean(loadCopiedNoteStyle()));
    setCopiedJustNow(false);
    setDefaultSaved(false);
  }, [open]);

  if (!open) return null;

  const paper = paperOf(value.appearance);
  const typo = resolveNoteTypography(value.appearance, globalFontSize, globalFontWeight);
  const pal = paletteOf(value.color);

  const updateDraft = (patch: Partial<NoteStyleDraft>) => {
    onPreviewChange({ ...value, ...patch });
  };

  const handlePattern = (pattern: Pattern) => {
    updateDraft({ appearance: withPaperPattern(value.appearance, pattern) });
  };

  const handleIntensity = (intensity: number) => {
    updateDraft({ appearance: withPaperPattern(value.appearance, paper.pattern, intensity) });
  };

  const handleCopy = () => {
    saveCopiedNoteStyle(value);
    setHasCopied(true);
    setCopiedJustNow(true);
    window.setTimeout(() => setCopiedJustNow(false), 1200);
  };

  const handlePaste = () => {
    const saved = loadCopiedNoteStyle();
    if (!saved) return;
    onPreviewChange(saved);
  };

  const handleReset = () => {
    onPreviewChange({
      color: 'green',
      font: '',
      appearance: {
        version: 1,
        paper: { pattern: 'plain', intensity: 0.55 },
        sticker: value.appearance.sticker ?? null,
      },
    });
  };

  const handleSaveDefault = () => {
    void Promise.resolve(onSetAsDefault(value)).then(() => {
      setDefaultSaved(true);
      window.setTimeout(() => setDefaultSaved(false), 1400);
    });
  };

  return (
    <div
      className="hmn-ap-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('notes.appearance.title')}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) {
          e.stopPropagation();
          onCancel();
        }
      }}
    >
      <div
        className="hmn-ap-panel"
        onPointerDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <div className="hmn-ap-head">
          <h3 className="hmn-ap-title">{t('notes.appearance.title')}</h3>
          <button
            type="button"
            className="hmn-ap-tool-btn"
            aria-label={t('common.cancel')}
            onClick={onCancel}
          >
            <X size={12} strokeWidth={2.2} />
          </button>
        </div>

        {/* 六套精选纸色+底纹组合预设 */}
        <div className="hmn-ap-section">
          <div className="hmn-ap-label">
            <span>{t('notes.appearance.presets')}</span>
          </div>
          <div className="hmn-ap-presets">
            {PAPER_PRESETS.map((preset) => {
              const selected =
                value.color.toUpperCase() === preset.color && paper.pattern === preset.pattern;
              const previewCss = paperStyle(
                {
                  color: preset.color,
                  font: '',
                  appearance: { version: 1, paper: { pattern: preset.pattern, intensity: 0.72 } },
                },
                12,
              );
              return (
                <button
                  key={preset.name}
                  type="button"
                  className={`hmn-ap-preset${selected ? ' is-selected' : ''}`}
                  style={previewCss}
                  onClick={() =>
                    updateDraft({
                      color: preset.color,
                      appearance: withPaperPattern(value.appearance, preset.pattern, 0.55),
                    })
                  }
                >
                  {t(`notes.appearance.presetNames.${preset.name}`)}
                </button>
              );
            })}
          </div>
        </div>

        {/* 纸张颜色 */}
        <div className="hmn-ap-section">
          <div className="hmn-ap-label">
            <span>{t('notes.color')}</span>
          </div>
          <div className="hmn-ap-swatches">
            {paletteChoices.map((cid) => {
              const p = paletteOf(cid);
              const selected = cid.toUpperCase() === value.color.toUpperCase();
              const label = isHexColor(cid) ? cid : t(`notes.colors.${cid as NotePresetColor}`);
              return (
                <button
                  key={cid}
                  type="button"
                  className={`hmn-ap-swatch${selected ? ' is-selected' : ''}`}
                  style={{ backgroundColor: p.bg }}
                  title={label}
                  aria-label={label}
                  onClick={() => updateDraft({ color: cid })}
                />
              );
            })}
            <label
              className="hmn-ap-swatch-custom"
              title={t('notes.pickCustomColor')}
              aria-label={t('notes.pickCustomColor')}
              onPointerDown={() => onPickingColorChange?.(true)}
            >
              <Plus size={11} strokeWidth={2.4} />
              <input
                type="color"
                value={isHexColor(value.color) ? value.color : pal.bg}
                onChange={(e) => {
                  onPickingColorChange?.(false);
                  const hex = e.target.value.toUpperCase();
                  if (isHexColor(hex)) updateDraft({ color: hex });
                }}
                onBlur={() => onPickingColorChange?.(false)}
              />
            </label>
          </div>
        </div>

        {/* 纸张底纹与浓度 */}
        <div className="hmn-ap-section">
          <div className="hmn-ap-label">
            <span>{t('notes.appearance.pattern')}</span>
            {paper.pattern !== 'plain' && <span>{Math.round(paper.intensity * 100)}%</span>}
          </div>
          <div className="hmn-ap-chips">
            {patterns.map((pat) => (
              <button
                key={pat}
                type="button"
                className={`hmn-ap-chip${paper.pattern === pat ? ' is-active' : ''}`}
                onClick={() => handlePattern(pat)}
              >
                {t(`notes.appearance.patterns.${pat}`)}
              </button>
            ))}
          </div>
          {paper.pattern !== 'plain' && (
            <input
              type="range"
              className="hmn-ap-range"
              min={15}
              max={100}
              step={5}
              value={Math.round(paper.intensity * 100)}
              aria-label={t('notes.appearance.intensity')}
              onChange={(e) => handleIntensity(Number(e.target.value) / 100)}
            />
          )}
        </div>

        {/* 单张字体 / 字号 / 字重 */}
        <div className="hmn-ap-section">
          <div className="hmn-ap-label">
            <span>{t('notes.appearance.typography')}</span>
            <span>
              {typo.fontSize}px · {typo.fontWeight}
            </span>
          </div>
          <div className="hmn-ap-row">
            <select
              className="hmn-ap-select"
              value={value.font}
              aria-label={t('notes.appearance.font')}
              onChange={(e) => updateDraft({ font: e.target.value })}
            >
              <option value="">{t('notes.appearance.inheritGlobal')}</option>
              {NOTE_FONT_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
            <select
              className="hmn-ap-select"
              style={{ maxWidth: 84 }}
              value={typo.hasCustomWeight ? String(typo.fontWeight) : ''}
              aria-label={t('notes.appearance.weight')}
              onChange={(e) => {
                const raw = e.target.value;
                updateDraft({
                  appearance: withTypographyPatch(value.appearance, {
                    fontWeight: raw ? Number(raw) : undefined,
                  }),
                });
              }}
            >
              <option value="">{t('notes.appearance.autoWeight')}</option>
              {NOTE_WEIGHT_PRESETS.map((w) => (
                <option key={w} value={w}>
                  {w}
                </option>
              ))}
            </select>
          </div>
          <input
            type="range"
            className="hmn-ap-range"
            min={13}
            max={24}
            step={1}
            value={typo.fontSize}
            aria-label={t('notes.appearance.fontSize')}
            onChange={(e) =>
              updateDraft({
                appearance: withTypographyPatch(value.appearance, {
                  fontSize: Number(e.target.value),
                }),
              })
            }
          />
        </div>

        {extraSection}

        {/* 样式复用与默认项 */}
        <div className="hmn-ap-tools">
          <button type="button" className="hmn-ap-tool-btn" onClick={handleCopy}>
            {copiedJustNow ? <Check size={11} /> : <Copy size={11} />}{' '}
            {copiedJustNow ? t('notes.appearance.copied') : t('notes.appearance.copyStyle')}
          </button>
          <button
            type="button"
            className="hmn-ap-tool-btn"
            disabled={!hasCopied}
            onClick={handlePaste}
          >
            <ClipboardPaste size={11} /> {t('notes.appearance.pasteStyle')}
          </button>
          <button type="button" className="hmn-ap-tool-btn" onClick={handleSaveDefault}>
            {defaultSaved ? <Check size={11} /> : <Sparkles size={11} />}{' '}
            {defaultSaved ? t('notes.appearance.defaultSaved') : t('notes.appearance.setAsDefault')}
          </button>
          <button type="button" className="hmn-ap-tool-btn" onClick={handleReset}>
            <RotateCcw size={11} /> {t('notes.appearance.reset')}
          </button>
        </div>

        <div className="hmn-ap-footer">
          <button type="button" className="hmn-ap-btn" onClick={onCancel}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="hmn-ap-btn hmn-ap-btn--primary"
            onClick={() => void onApply(value)}
          >
            {t('notes.appearance.apply')}
          </button>
        </div>
      </div>
    </div>
  );
}
