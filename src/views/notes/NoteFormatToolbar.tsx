// Hold My Notes 1:1 展开式「Aa」格式化工具栏：
// 左侧：Body ▾ 段落/标题下拉 | 无序列表 · 待办清单 | B · I · U · S · 🔗 | 单条便签独立字体下拉菜单（自带字体实时预览）

import './notes-format-toolbar.css';

import { Check, ChevronDown, Link2, List, ListTodo } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { NoteFontStyle } from '@/lib/types';

import type { RichBlockType, RichFormatCommand, RichFormatState } from './NoteRichEditor';
import { getNoteFontPreset, NOTE_FONT_PRESETS, noteBodyWeight, noteFontDisplayName } from './noteTheme';

export interface NoteFormatToolbarProps {
  open: boolean;
  formatState: RichFormatState;
  noteFont: string;
  globalFontStyle: NoteFontStyle | undefined;
  globalCustomFont?: string;
  fontWeight?: number;
  onSelectBlock: (block: RichBlockType) => void;
  onToggleBullet: () => void;
  onToggleTodo: () => void;
  onToggleFormat: (cmd: RichFormatCommand) => void;
  onOpenLink: () => void;
  onSelectFont: (font: string) => void;
  onChangeFontWeight?: (weight: number) => void;
}

export function NoteFormatToolbar({
  open,
  formatState,
  noteFont,
  globalFontStyle,
  globalCustomFont,
  fontWeight,
  onSelectBlock,
  onToggleBullet,
  onToggleTodo,
  onToggleFormat,
  onOpenLink,
  onSelectFont,
  onChangeFontWeight,
}: NoteFormatToolbarProps) {
  const { t } = useTranslation();
  const [menu, setMenu] = useState<'block' | 'font' | null>(null);
  const [customFontDraft, setCustomFontDraft] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) setMenu(null);
  }, [open]);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setMenu(null);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [menu]);

  const blockLabel =
    formatState.blockType === 'h1'
      ? 'H1'
      : formatState.blockType === 'h2'
        ? 'H2'
        : formatState.blockType === 'h3'
          ? 'H3'
          : t('notes.blockBody');

  const fontLabel = noteFontDisplayName(noteFont, globalFontStyle, globalCustomFont);
  const normalizedFont = noteFont.trim().toLowerCase();
  const activePreset = getNoteFontPreset(normalizedFont || globalFontStyle);
  const curWeight = noteBodyWeight(fontWeight);
  const weightStep = activePreset?.weightSupport === 'variable' ? 10 : 100;
  const weightMin = activePreset?.minWeight ?? 100;
  const weightMax = activePreset?.maxWeight ?? 800;

  return (
    <div
      ref={wrapRef}
      className={`hmn-fmt-bar-wrap${open ? ' is-open' : ''}`}
      aria-hidden={!open}
      {...(!open ? ({ inert: '' } as Record<string, string>) : {})}
    >
      <div className="hmn-fmt-bar-inner">
        <div
          className="hmn-fmt-bar"
          role="toolbar"
          aria-label={t('notes.formatToolbar')}
          {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
        >
        {/* 段落 / 标题下拉 */}
        <div className="hmn-fmt-menu-anchor">
          <button
            type="button"
            className={`hmn-fmt-select${menu === 'block' ? ' is-open' : ''}`}
            aria-haspopup="menu"
            aria-expanded={menu === 'block'}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setMenu((m) => (m === 'block' ? null : 'block'))}
          >
            <span>{blockLabel}</span>
            <ChevronDown size={11} strokeWidth={2.2} aria-hidden="true" />
          </button>
          {menu === 'block' && (
            <div className="hmn-fmt-popover hmn-fmt-popover--left" role="menu">
              {(
                [
                  ['body', t('notes.blockBody'), 'hmn-fmt-opt--body'],
                  ['h1', t('notes.blockH1'), 'hmn-fmt-opt--h1'],
                  ['h2', t('notes.blockH2'), 'hmn-fmt-opt--h2'],
                  ['h3', t('notes.blockH3'), 'hmn-fmt-opt--h3'],
                ] as [RichBlockType, string, string][]
              ).map(([id, label, cls]) => {
                const active = formatState.blockType === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className={`hmn-fmt-opt ${cls}${active ? ' is-active' : ''}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      onSelectBlock(id);
                      setMenu(null);
                    }}
                  >
                    <span className="hmn-fmt-opt__check">
                      {active && <Check size={11} strokeWidth={2.8} />}
                    </span>
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <span role="separator" aria-orientation="vertical" className="hmn-fmt-sep" />

        {/* 无序列表 & 待办复选框 */}
        <div role="group" aria-label={t('notes.listGroup')} className="hmn-fmt-group">
          <button
            type="button"
            className="hmn-fmt-btn"
            aria-label={t('notes.bulletList')}
            aria-pressed={formatState.bullet}
            data-tip={t('notes.bulletList')}
            data-tip-side="top"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onToggleBullet}
          >
            <List size={13.5} strokeWidth={2} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="hmn-fmt-btn"
            aria-label={t('notes.insertTodo')}
            aria-pressed={formatState.todo}
            data-tip={t('notes.insertTodo')}
            data-tip-side="top"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onToggleTodo}
          >
            <ListTodo size={13.5} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>

        <span role="separator" aria-orientation="vertical" className="hmn-fmt-sep" />

        {/* B / I / U / S / 🔗 */}
        <div role="group" aria-label={t('notes.formatToolbar')} className="hmn-fmt-group">
          <button
            type="button"
            className="hmn-fmt-btn hmn-fmt-btn--b"
            aria-label={t('notes.formatBold')}
            aria-pressed={formatState.bold}
            data-tip={t('notes.formatBold')}
            data-tip-side="top"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onToggleFormat('bold')}
          >
            B
          </button>
          <button
            type="button"
            className="hmn-fmt-btn hmn-fmt-btn--i"
            aria-label={t('notes.formatItalic')}
            aria-pressed={formatState.italic}
            data-tip={t('notes.formatItalic')}
            data-tip-side="top"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onToggleFormat('italic')}
          >
            I
          </button>
          <button
            type="button"
            className="hmn-fmt-btn hmn-fmt-btn--u"
            aria-label={t('notes.formatUnderline')}
            aria-pressed={formatState.underline}
            data-tip={t('notes.formatUnderline')}
            data-tip-side="top"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onToggleFormat('underline')}
          >
            U
          </button>
          <button
            type="button"
            className="hmn-fmt-btn hmn-fmt-btn--s"
            aria-label={t('notes.formatStrike')}
            aria-pressed={formatState.strike}
            data-tip={t('notes.formatStrike')}
            data-tip-side="top"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onToggleFormat('strikeThrough')}
          >
            S
          </button>
          <button
            type="button"
            className="hmn-fmt-btn"
            aria-label={t('notes.addLink')}
            aria-pressed={formatState.hasLink}
            data-tip={t('notes.addLink')}
            data-tip-side="top"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onOpenLink}
          >
            <Link2 size={13} strokeWidth={2.1} aria-hidden="true" />
          </button>
        </div>

        <span role="separator" aria-orientation="vertical" className="hmn-fmt-sep" />

        {/* 单条便签独立字体选择器（复刻视频 00:31–00:33 macOS 字体下拉菜单） */}
        <div className="hmn-fmt-menu-anchor hmn-fmt-menu-anchor--font">
          <button
            type="button"
            className={`hmn-fmt-select hmn-fmt-select--font${menu === 'font' ? ' is-open' : ''}`}
            aria-haspopup="menu"
            aria-expanded={menu === 'font'}
            data-tip={t('notes.noteFont')}
            data-tip-side="top"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setCustomFontDraft(
                noteFont && !NOTE_FONT_PRESETS.some((p) => p.id === normalizedFont) ? noteFont : '',
              );
              setMenu((m) => (m === 'font' ? null : 'font'));
            }}
          >
            <span className="hmn-fmt-select__label">{fontLabel}</span>
            <ChevronDown size={11} strokeWidth={2.2} aria-hidden="true" />
          </button>
          {menu === 'font' && (
            <div className="hmn-fmt-popover hmn-fmt-popover--right hmn-fmt-popover--font" role="menu">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={noteFont.trim() === ''}
                className={`hmn-fmt-opt${noteFont.trim() === '' ? ' is-active' : ''}`}
                onClick={() => {
                  onSelectFont('');
                  setMenu(null);
                }}
              >
                <span className="hmn-fmt-opt__check">
                  {noteFont.trim() === '' && <Check size={11} strokeWidth={2.8} />}
                </span>
                <span>{t('notes.fontDefault')}</span>
              </button>
              <div className="hmn-fmt-popover__divider" />
              {NOTE_FONT_PRESETS.map((preset) => {
                const active = normalizedFont === preset.id;
                const badge =
                  preset.weightSupport === 'variable'
                    ? 'VF'
                    : preset.weightSupport === 'multi' && preset.bundled
                      ? '7W'
                      : null;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className={`hmn-fmt-opt${active ? ' is-active' : ''}`}
                    style={{
                      fontFamily: preset.css,
                      fontWeight: preset.recommendedWeight,
                    }}
                    onClick={() => {
                      onSelectFont(preset.id);
                      setMenu(null);
                    }}
                  >
                    <span className="hmn-fmt-opt__check">
                      {active && <Check size={11} strokeWidth={2.8} />}
                    </span>
                    <span className="hmn-fmt-opt__label">
                      {preset.labelKey ? t(preset.labelKey) : preset.label}
                    </span>
                    {badge && <span className="hmn-fmt-opt__tag">{badge}</span>}
                  </button>
                );
              })}
              {onChangeFontWeight && (
                <>
                  <div className="hmn-fmt-popover__divider" />
                  <div className="hmn-fmt-weight-box" onMouseDown={(e) => e.stopPropagation()}>
                    <div className="hmn-fmt-weight-box__head">
                      <span>{t('settings.notes.fontWeight')}</span>
                      <span className="cn-numeric">{curWeight}</span>
                    </div>
                    <input
                      type="range"
                      className="hmn-fmt-weight-range"
                      min={weightMin}
                      max={weightMax}
                      step={weightStep}
                      value={Math.max(weightMin, Math.min(weightMax, curWeight))}
                      aria-label={t('settings.notes.fontWeight')}
                      onChange={(e) => onChangeFontWeight(Number(e.target.value))}
                    />
                    <div className="hmn-fmt-weight-pills">
                      {[300, 400, 500, 600, 700].map((w) => (
                        <button
                          key={w}
                          type="button"
                          className={`hmn-fmt-weight-pill${Math.abs(curWeight - w) < 50 ? ' is-active' : ''}`}
                          onClick={() => onChangeFontWeight(w)}
                        >
                          {w}
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}
              <div className="hmn-fmt-popover__divider" />
              <form
                className="hmn-fmt-custom-font"
                onSubmit={(e) => {
                  e.preventDefault();
                  const val = customFontDraft.trim();
                  if (val) {
                    onSelectFont(val);
                    setMenu(null);
                  }
                }}
              >
                <input
                  type="text"
                  value={customFontDraft}
                  placeholder={t('notes.customFontInlinePlaceholder')}
                  onChange={(e) => setCustomFontDraft(e.target.value)}
                />
              </form>
            </div>
          )}
        </div>
      </div>
      </div>
    </div>
  );
}
