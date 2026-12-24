// 设置页 → 边缘便签：字体卡片网格 + 字重滑块/快捷档位 + 可编辑便签实时预览卡片

import './notes-fonts.css';
import './notes-font-settings.css';

import { Check, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { NoteFontStyle, Settings } from '@/lib/types';
import { Slider, TextField } from '@/ui/controls';
import { Row } from '@/views/main/settingsParts';

import {
  getNoteFontPreset,
  NOTE_WEIGHT_PRESETS,
  noteBodyFont,
  noteBodySizePx,
  noteBodyWeight,
  paletteOf,
} from './noteTheme';

interface FontCardDef {
  id: NoteFontStyle;
  labelKey: string;
  badgeKey: string;
  sample: string;
  css: string;
  /** 未选中/未悬停时的轻量系统字体回退（避免打开设置瞬间解码全部 6 套内置 CJK 字体） */
  fallbackCss: string;
  previewWeight?: number;
}

const FALLBACK_HAND = "'Segoe Print', 'Hiragino Maru Gothic ProN', cursive, var(--hmn-font-sans)";
const FALLBACK_KAI = "'KaiTi', 'STKaiti', 'Kaiti SC', serif";
const FALLBACK_MONO = "'Cascadia Code', 'JetBrains Mono', ui-monospace, Consolas, monospace";

const FONT_CARDS: FontCardDef[] = [
  {
    id: 'yozai',
    labelKey: 'settings.notes.fontYozai',
    badgeKey: 'settings.notes.fontBadgeHand',
    sample: '悠哉手写 Aa 0123',
    css: 'var(--hmn-font-yozai)',
    fallbackCss: FALLBACK_HAND,
  },
  {
    id: 'pinru',
    labelKey: 'settings.notes.fontPinru',
    badgeKey: 'settings.notes.fontBadgeHand',
    sample: '品如手写 Aa 0123',
    css: 'var(--hmn-font-pinru)',
    fallbackCss: FALLBACK_HAND,
  },
  {
    id: 'allseto',
    labelKey: 'settings.notes.fontAllseto',
    badgeKey: 'settings.notes.fontBadgeHand',
    sample: '全濑体字 Aa 0123',
    css: 'var(--hmn-font-allseto)',
    fallbackCss: FALLBACK_HAND,
  },
  {
    id: 'zhushi',
    labelKey: 'settings.notes.fontZhushi',
    badgeKey: 'settings.notes.fontBadgeMulti7',
    sample: '竹石钢笔 Aa 0123',
    css: 'var(--hmn-font-zhushi)',
    fallbackCss: FALLBACK_KAI,
    previewWeight: 600,
  },
  {
    id: 'wenkai',
    labelKey: 'settings.notes.fontWenkai',
    badgeKey: 'settings.notes.fontBadgeKai',
    sample: '霞鹜文楷 Aa 0123',
    css: 'var(--hmn-font-wenkai)',
    fallbackCss: FALLBACK_KAI,
  },
  {
    id: 'clawd-mono',
    labelKey: 'settings.notes.fontClawdMono',
    badgeKey: 'settings.notes.fontBadgeVarMono',
    sample: 'Clawd 0O1lI !=',
    css: 'var(--hmn-font-clawd-mono)',
    fallbackCss: FALLBACK_MONO,
  },
  {
    id: 'sans',
    labelKey: 'settings.notes.fontSans',
    badgeKey: 'settings.notes.fontBadgeSans',
    sample: '清晰无衬线 Aa 01',
    css: 'var(--hmn-font-sans)',
    fallbackCss: 'var(--hmn-font-sans)',
  },
  {
    id: 'custom',
    labelKey: 'settings.notes.fontCustom',
    badgeKey: 'settings.notes.fontBadgeCustom',
    sample: 'System Font Aa',
    css: 'var(--hmn-font-sans)',
    fallbackCss: 'var(--hmn-font-sans)',
  },
];

function weightNameKey(w: number): string {
  if (w <= 150) return 'settings.notes.weightThin';
  if (w <= 250) return 'settings.notes.weightExtraLight';
  if (w <= 350) return 'settings.notes.weightLight';
  if (w <= 450) return 'settings.notes.weightRegular';
  if (w <= 550) return 'settings.notes.weightMedium';
  if (w <= 650) return 'settings.notes.weightSemibold';
  if (w <= 750) return 'settings.notes.weightBold';
  return 'settings.notes.weightHeavy';
}

export interface NoteFontSettingsProps {
  settings: Settings;
  set: (mutate: (draft: Settings) => void) => void;
}

export function NoteFontSettings({ settings, set }: NoteFontSettingsProps) {
  const { t, i18n } = useTranslation();
  const fontStyle = settings.notes.fontStyle ?? 'yozai';
  const customFont = settings.notes.customFont ?? '';
  const fontSize = noteBodySizePx(settings.notes.fontSize);
  const fontWeight = noteBodyWeight(settings.notes.fontWeight);
  const preset = getNoteFontPreset(fontStyle);
  const pal = paletteOf(settings.notes.defaultColor);

  const defaultSample = t('settings.notes.fontPreviewSample');
  const [sampleText, setSampleText] = useState(defaultSample);
  const [edited, setEdited] = useState(false);
  // 仅对当前选中以及用户实际悬停/聚焦过的字体卡片应用内置 @font-face，避免打开设置即触发 45.5MB 全量字体解码
  const [loadedFonts, setLoadedFonts] = useState<Set<NoteFontStyle>>(() => new Set([fontStyle]));

  const markFontLoaded = useCallback((id: NoteFontStyle) => {
    setLoadedFonts((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  useEffect(() => {
    markFontLoaded(fontStyle);
  }, [fontStyle, markFontLoaded]);

  useEffect(() => {
    if (!edited) setSampleText(defaultSample);
  }, [defaultSample, edited, i18n.language]);

  const activeCss = noteBodyFont(fontStyle, customFont);
  const activeCard = FONT_CARDS.find((c) => c.id === fontStyle);
  const activeDisplayName =
    fontStyle === 'custom' && customFont.trim()
      ? customFont.trim()
      : activeCard
        ? t(activeCard.labelKey)
        : fontStyle;

  const isVariable = preset?.weightSupport === 'variable';
  const isMulti = preset?.weightSupport === 'multi';
  const minW = preset?.minWeight ?? 100;
  const maxW = preset?.maxWeight ?? 800;
  const stepW = isVariable ? 10 : 100;
  const chipList =
    preset?.weights ??
    (isVariable ? NOTE_WEIGHT_PRESETS : ([300, 400, 500, 600, 700] as const));

  const clampedWeight = Math.max(minW, Math.min(maxW, fontWeight));

  return (
    <>
      <Row title={t('settings.notes.fontStyle')} desc={t('settings.notes.fontStyleDesc')} />
      <div className="hmn-font-grid" role="radiogroup" aria-label={t('settings.notes.fontStyle')}>
        {FONT_CARDS.map((card) => {
          const active = fontStyle === card.id;
          const useLiveFont = active || loadedFonts.has(card.id);
          const cardCss = useLiveFont
            ? card.id === 'custom' && customFont.trim()
              ? noteBodyFont('custom', customFont)
              : card.css
            : card.fallbackCss;
          const sampleWeight = active
            ? clampedWeight
            : card.previewWeight ?? 400;
          return (
            <button
              key={card.id}
              type="button"
              role="radio"
              aria-checked={active}
              className={`hmn-font-card${active ? ' is-active' : ''}`}
              onPointerEnter={() => markFontLoaded(card.id)}
              onFocus={() => markFontLoaded(card.id)}
              onClick={() => {
                markFontLoaded(card.id);
                set((d) => {
                  d.notes.fontStyle = card.id;
                });
              }}
            >
              <div className="hmn-font-card__top">
                <span className="hmn-font-card__name">{t(card.labelKey)}</span>
                <span className="hmn-font-card__badge">{t(card.badgeKey)}</span>
              </div>
              <div
                className="hmn-font-card__sample"
                style={{ fontFamily: cardCss, fontWeight: sampleWeight }}
              >
                {card.sample}
              </div>
              {active && (
                <span className="hmn-font-card__check" aria-hidden="true">
                  <Check size={10} strokeWidth={3} />
                </span>
              )}
            </button>
          );
        })}
      </div>

      {fontStyle === 'custom' && (
        <Row title={t('settings.notes.customFont')} desc={t('settings.notes.customFontDesc')}>
          <TextField
            value={customFont}
            placeholder={t('settings.notes.customFontPlaceholder')}
            onChange={(e) => set((d) => void (d.notes.customFont = e.target.value))}
          />
        </Row>
      )}

      <Row
        title={t('settings.notes.fontWeight')}
        desc={
          isVariable
            ? t('settings.notes.fontWeightDescVar')
            : isMulti
              ? t('settings.notes.fontWeightDescMulti', { count: preset?.weights?.length ?? 5 })
              : t('settings.notes.fontWeightDescSingle')
        }
      >
        <div className="hmn-weight-ctrl">
          <div className="hmn-weight-slider-row">
            <Slider
              min={minW}
              max={maxW}
              step={stepW}
              value={clampedWeight}
              onChange={(v) => set((d) => void (d.notes.fontWeight = v))}
            />
            <span className="hmn-weight-readout cn-numeric">
              {clampedWeight} · {t(weightNameKey(clampedWeight))}
            </span>
          </div>
          <div className="hmn-weight-chips" role="group" aria-label={t('settings.notes.fontWeight')}>
            {chipList.map((w) => {
              const active = Math.abs(clampedWeight - w) < (isVariable ? 15 : 50);
              const isRec = preset && preset.recommendedWeight === w && preset.recommendedWeight !== 400;
              return (
                <button
                  key={w}
                  type="button"
                  className={`hmn-weight-chip${active ? ' is-active' : ''}`}
                  data-tip={
                    isRec
                      ? `${w} · ${t(weightNameKey(w))} (${t('settings.notes.weightRecommended')})`
                      : `${w} · ${t(weightNameKey(w))}`
                  }
                  onClick={() => set((d) => void (d.notes.fontWeight = w))}
                >
                  <span>{w}</span>
                  {isRec && <span className="hmn-weight-chip__dot" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
          {preset && preset.recommendedWeight !== 400 && clampedWeight !== preset.recommendedWeight && (
            <div className="hmn-weight-hint">
              <button
                type="button"
                className="hmn-weight-rec-btn"
                onClick={() => set((d) => void (d.notes.fontWeight = preset.recommendedWeight))}
              >
                {t('settings.notes.applyRecommendedWeight', { weight: preset.recommendedWeight })}
              </button>
            </div>
          )}
        </div>
      </Row>

      <Row title={t('settings.notes.fontSize')} desc={t('settings.notes.fontSizeDesc')}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 180 }}>
          <Slider
            min={13}
            max={24}
            step={1}
            value={fontSize}
            onChange={(v) => set((d) => void (d.notes.fontSize = v))}
          />
          <span className="cn-numeric" style={{ fontSize: 12, minWidth: 34, textAlign: 'right' }}>
            {fontSize}px
          </span>
        </div>
      </Row>

      {/* 交互式实时便签字体预览卡片 */}
      <div className="hmn-font-preview-wrap">
        <div
          className={`hmn-font-preview-card${pal.isDark ? ' is-dark-card' : ''}`}
          style={{ backgroundColor: pal.bg, color: pal.ink }}
        >
          <div className="hmn-font-preview-head">
            <span className="hmn-font-preview-title">
              <span className="hmn-font-preview-dots" aria-hidden="true">
                <i />
                <i />
              </span>
              <span>{t('settings.notes.fontPreviewTitle')}</span>
            </span>
            <span className="hmn-font-preview-meta">
              <span>{activeDisplayName}</span>
              <span>·</span>
              <span>{fontSize}px</span>
              <span>·</span>
              <span>W{clampedWeight}</span>
              {edited && (
                <button
                  type="button"
                  className="hmn-font-preview-reset"
                  onClick={() => {
                    setEdited(false);
                    setSampleText(defaultSample);
                  }}
                >
                  <RotateCcw size={10} />
                  <span>{t('settings.notes.fontPreviewReset')}</span>
                </button>
              )}
            </span>
          </div>
          <textarea
            className="hmn-font-preview-input"
            aria-label={t('settings.notes.fontPreviewTitle')}
            value={sampleText}
            spellCheck={false}
            style={{
              fontFamily: activeCss,
              fontSize,
              fontWeight: clampedWeight,
            }}
            onChange={(e) => {
              setEdited(true);
              setSampleText(e.target.value);
            }}
          />
          <div
            className="hmn-font-preview-footer"
            style={{ fontFamily: activeCss }}
          >
            <span style={{ fontWeight: clampedWeight }}>
              {t('settings.notes.fontPreviewNormal')} · 0O1lI {'->'} 2026
            </span>
            <strong style={{ fontWeight: Math.min(800, Math.max(700, clampedWeight + 150)) }}>
              {t('settings.notes.fontPreviewBold')}
            </strong>
          </div>
        </div>
      </div>
    </>
  );
}
