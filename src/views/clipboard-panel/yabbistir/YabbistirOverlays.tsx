// yabbistir 模式的全部浮层与原子控件：
// Keycap / RowIcon / CategoryMenuView / ActionMenuView / PinPopoverView / TransformPanelView

import clsx from 'clsx';
import {
  AlignLeft,
  ArrowDownToLine,
  ArrowLeftRight,
  ArrowUpToLine,
  Braces,
  Check,
  Clock,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FileDown,
  FileText,
  Folder,
  Hash,
  Keyboard,
  KeyRound,
  Languages,
  Layers,
  LayoutGrid,
  Link2,
  Pin,
  Plus,
  RefreshCw,
  ScanText,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  Tag,
  Trash2,
  Type,
  X,
  Image as ImageIcon,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { assetUrl, isMac } from '@/lib/platform';
import type { ClipGroup, ClipItem } from '@/lib/types';

import {
  classifyItem,
  extractHost,
  formatHex,
  letterTileForHost,
  parseColor,
  yabCategoryDotColor,
  type YabTransform,
  type YabTransformSectionIcon,
} from './yabTransforms';
import type { FluidPresenceState } from './yabSpring';

export interface YabAnchorRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export function CommandRowIcon({ icon }: { icon: 'hash' | 'clock' }) {
  return (
    <span className="yab-icon-glyph">
      {icon === 'hash' ? <Hash size={13} strokeWidth={1.8} /> : <Clock size={13} strokeWidth={1.8} />}
    </span>
  );
}

function TransformSectionIcon({ icon }: { icon: YabTransformSectionIcon }) {
  switch (icon) {
    case 'target':
      return <Folder size={13} strokeWidth={1.75} />;
    case 'base64':
      return <ArrowLeftRight size={13} strokeWidth={1.75} />;
    case 'convert':
      return <RefreshCw size={12.5} strokeWidth={1.75} />;
    case 'url':
      return <Link2 size={13} strokeWidth={1.75} />;
    case 'json':
      return <Braces size={12.5} strokeWidth={1.75} />;
    case 'text':
      return <AlignLeft size={13} strokeWidth={1.75} />;
    case 'builtin':
      return <Keyboard size={13} strokeWidth={1.75} />;
    case 'dato':
      return <Sparkles size={12.5} strokeWidth={1.75} />;
  }
}

function TransformResultIcon({ icon }: { icon: NonNullable<YabTransform['resultIcon']> }) {
  switch (icon) {
    case 'file':
      return <FileDown size={15} strokeWidth={1.75} />;
    case 'imageConvert':
      return <ImageIcon size={15} strokeWidth={1.75} />;
    case 'ocr':
      return <ScanText size={15} strokeWidth={1.75} />;
    case 'translate':
      return <Languages size={15} strokeWidth={1.75} />;
    case 'pin':
      return <Pin size={15} strokeWidth={1.75} />;
  }
}

export const MOD_KEY = isMac ? '⌘' : 'Ctrl';

export function Keycap({ label }: { label: string }) {
  return <span className="yab-keycap">{label}</span>;
}

export function Keycaps({ keys }: { keys: string[] }) {
  if (!keys.length) return null;
  return (
    <span className="yab-keys">
      {keys.map((k, i) => (
        <Keycap key={`${k}-${i}`} label={k} />
      ))}
    </span>
  );
}

/** 20×20px 行首图标（1:1 对齐 HistoryRowView.swift RowIcon） */
export function RowIcon({ item, fullText }: { item: ClipItem; fullText?: string | null }) {
  const kind = classifyItem(item, fullText);
  const raw = (fullText ?? item.preview ?? '').trim();

  if (kind === 'color') {
    const c = parseColor(raw);
    return <span className="yab-color-dot" style={{ background: c ? formatHex(c) : '#888' }} />;
  }
  if (kind === 'link') {
    const tile = letterTileForHost(extractHost(raw));
    return (
      <span className="yab-letter-tile" style={{ background: tile.color }}>
        {tile.letter}
      </span>
    );
  }
  if (kind === 'image') {
    const src = assetUrl(item.thumbPath ?? item.filePath);
    if (src) return <img className="yab-row-thumb" src={src} alt="" draggable={false} />;
    return (
      <span className="yab-icon-glyph">
        <ImageIcon size={13} strokeWidth={1.8} />
      </span>
    );
  }
  if (kind === 'code') {
    return (
      <span className="yab-icon-glyph">
        <Code2 size={13} strokeWidth={1.8} />
      </span>
    );
  }
  if (kind === 'files') {
    return (
      <span className="yab-icon-glyph">
        <FileText size={13} strokeWidth={1.8} />
      </span>
    );
  }
  if (kind === 'otp') {
    return (
      <span className="yab-icon-glyph">
        <KeyRound size={13} strokeWidth={1.8} />
      </span>
    );
  }
  return (
    <span className="yab-icon-glyph">
      <AlignLeft size={13} strokeWidth={1.8} />
    </span>
  );
}

// ───────────────────────── Categories Dropdown (Tab) ─────────────────────────

export function CategoryMenuView({
  groups,
  openCategoryIds,
  alwaysCategoryIds,
  selection,
  dark,
  presence = 'open',
  acceptsHover,
  onHighlight,
  onToggleCategory,
  onEditCategories,
}: {
  groups: ClipGroup[];
  openCategoryIds: number[];
  alwaysCategoryIds: number[];
  selection: number;
  dark: boolean;
  presence?: FluidPresenceState;
  acceptsHover: () => boolean;
  onHighlight: (idx: number) => void;
  onToggleCategory: (groupId: number) => void;
  onEditCategories: () => void;
}) {
  const { t } = useTranslation();
  const openSet = new Set(openCategoryIds);
  const alwaysSet = new Set(alwaysCategoryIds);
  const editIndex = groups.length;

  return (
    <div
      role="menu"
      className="yab-overlay yab-overlay--cat"
      data-state={presence}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="yab-menu-surface" style={{ width: 228 }}>
        <div className="yab-menu-scroll" style={{ maxHeight: 300 }}>
          {groups.map((g, idx) => {
            const shown = openSet.has(g.id);
            const isAlways = alwaysSet.has(g.id);
            return (
              <div
                key={g.id}
                role="menuitemcheckbox"
                aria-checked={shown}
                className={clsx('yab-menu-row yab-menu-row--cat', idx === selection && 'yab-menu-row--hi')}
                onMouseEnter={() => acceptsHover() && onHighlight(idx)}
                onClick={() => onToggleCategory(g.id)}
              >
                <span className="yab-menu-row__lead">
                  <span
                    className="yab-col__dot"
                    style={{
                      width: 9,
                      height: 9,
                      background: yabCategoryDotColor(g.color, idx, dark),
                      opacity: 1,
                      filter: 'none',
                    }}
                  />
                </span>
                <span className={clsx('yab-menu-row__title', shown && 'yab-menu-row__title--active')}>{g.name}</span>
                {isAlways && <span className="yab-cat-always-pill">{t('yab.editorAlways')}</span>}
                <Check
                  size={13.5}
                  strokeWidth={2.3}
                  className={clsx('yab-cat-check', shown && 'yab-cat-check--on')}
                />
              </div>
            );
          })}
          {groups.length > 0 && <div className="yab-menu-sep" />}
          <div
            role="menuitem"
            className={clsx('yab-menu-row', editIndex === selection && 'yab-menu-row--hi')}
            onMouseEnter={() => acceptsHover() && onHighlight(editIndex)}
            onClick={onEditCategories}
          >
            <span className="yab-menu-row__lead">
              <SlidersHorizontal size={13} strokeWidth={1.8} />
            </span>
            <span className="yab-menu-row__title">{t('yab.editCategories')}</span>
            <Keycaps keys={[MOD_KEY, 'E']} />
          </div>
        </div>
      </div>
    </div>
  );
}

// ───────────────────────── Actions Menu (Ctrl+K) ─────────────────────────

export interface YabActionEntry {
  id: string;
  group: number;
  label: string;
  icon:
    | 'paste'
    | 'plain'
    | 'copy'
    | 'stack'
    | 'remove'
    | 'pin'
    | 'favorite'
    | 'transform'
    | 'allTransforms'
    | 'category'
    | 'preview'
    | 'open'
    | 'edit'
    | 'switchMode'
    | 'delete';
  keys: string[];
  danger?: boolean;
  run: () => void;
}

function ActionIcon({ kind }: { kind: YabActionEntry['icon'] }) {
  switch (kind) {
    case 'paste':
      return <ArrowDownToLine size={13} strokeWidth={1.8} />;
    case 'plain':
      return <Type size={13} strokeWidth={1.8} />;
    case 'copy':
      return <Copy size={13} strokeWidth={1.8} />;
    case 'stack':
      return <Layers size={13} strokeWidth={1.8} />;
    case 'remove':
      return <X size={13} strokeWidth={1.8} />;
    case 'pin':
      return <Pin size={13} strokeWidth={1.8} />;
    case 'favorite':
      return <Star size={13} strokeWidth={1.8} />;
    case 'transform':
      return <Sparkles size={13} strokeWidth={1.8} />;
    case 'allTransforms':
      return <RefreshCw size={13} strokeWidth={1.8} />;
    case 'category':
      return <Tag size={13} strokeWidth={1.8} />;
    case 'preview':
      return <Eye size={13} strokeWidth={1.8} />;
    case 'open':
      return <ExternalLink size={13} strokeWidth={1.8} />;
    case 'edit':
      return <SlidersHorizontal size={13} strokeWidth={1.8} />;
    case 'switchMode':
      return <LayoutGrid size={13} strokeWidth={1.8} />;
    case 'delete':
      return <Trash2 size={13} strokeWidth={1.8} />;
  }
}

export function ActionMenuView({
  entries,
  selection,
  query,
  maxHeight,
  presence = 'open',
  acceptsHover,
  onQueryChange,
  onHighlight,
  onActivate,
  onComposingChange,
}: {
  entries: YabActionEntry[];
  selection: number;
  query: string;
  maxHeight: number;
  presence?: FluidPresenceState;
  acceptsHover: () => boolean;
  onQueryChange: (v: string) => void;
  onHighlight: (idx: number) => void;
  onActivate: (idx: number) => void;
  onComposingChange: (composing: boolean) => void;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);

  useEffect(() => {
    if (presence !== 'closing') inputRef.current?.focus();
  }, [presence]);

  useEffect(() => {
    rowRefs.current[selection]?.scrollIntoView({ block: 'nearest' });
  }, [selection]);

  const scrollMax = Math.max(120, maxHeight - 60);

  return (
    <div className="yab-overlay yab-overlay--actions" data-state={presence}>
      <div className="yab-menu-surface" style={{ width: 300 }}>
        <div className="yab-menu-scroll" style={{ maxHeight: scrollMax }}>
          {entries.length === 0 ? (
            <div className="yab-menu-row" style={{ color: 'var(--yab-text-secondary)' }}>
              {t('yab.actionsNone')}
            </div>
          ) : (
            entries.map((entry, idx) => {
              const showSep = idx > 0 && entries[idx - 1]!.group !== entry.group;
              return (
                <div key={entry.id}>
                  {showSep && <div className="yab-menu-sep" />}
                  <div
                    ref={(el) => {
                      rowRefs.current[idx] = el;
                    }}
                    className={clsx(
                      'yab-menu-row',
                      idx === selection && 'yab-menu-row--hi',
                      entry.danger && 'yab-menu-row--danger',
                    )}
                    onMouseEnter={() => acceptsHover() && onHighlight(idx)}
                    onClick={() => onActivate(idx)}
                  >
                    <span className="yab-menu-row__lead">
                      <ActionIcon kind={entry.icon} />
                    </span>
                    <span className="yab-menu-row__title">{entry.label}</span>
                    <Keycaps keys={entry.keys} />
                  </div>
                </div>
              );
            })
          )}
        </div>
        <div className="yab-menu-search yab-menu-search--bottom">
          <Search size={12} strokeWidth={2} />
          <input
            ref={inputRef}
            className="yab-menu-search__input"
            value={query}
            placeholder={t('yab.actionsSearch')}
            onChange={(e) => onQueryChange(e.target.value)}
            onCompositionStart={() => onComposingChange(true)}
            onCompositionEnd={() => onComposingChange(false)}
          />
        </div>
      </div>
    </div>
  );
}

// ───────────────────────── Add to Category Popover (Ctrl+P) ─────────────────────────

export type PinOption =
  | { kind: 'category'; group: ClipGroup; index: number; isMember: boolean }
  | { kind: 'create'; name: string };

export function PinPopoverView({
  options,
  selection,
  query,
  dark,
  presence = 'open',
  anchor,
  containerWidth,
  containerHeight,
  acceptsHover,
  onQueryChange,
  onHighlight,
  onActivate,
  onComposingChange,
}: {
  options: PinOption[];
  selection: number;
  query: string;
  dark: boolean;
  presence?: FluidPresenceState;
  anchor: YabAnchorRect | null;
  containerWidth: number;
  containerHeight: number;
  acceptsHover: () => boolean;
  onQueryChange: (v: string) => void;
  onHighlight: (idx: number) => void;
  onActivate: (idx: number) => void;
  onComposingChange: (composing: boolean) => void;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const width = 264;
  const margin = 8;

  const [pos, setPos] = useState<{ left: number; top: number; origin: string }>(() => {
    const rawLeft = anchor ? anchor.right - 40 : Math.round((containerWidth - width) / 2);
    const left = Math.max(margin, Math.min(rawLeft, Math.max(margin, containerWidth - width - margin)));
    const top = Math.max(margin, anchor ? anchor.top + 6 : 64);
    return { left: Math.round(left), top: Math.round(top), origin: 'top left' };
  });

  useLayoutEffect(() => {
    const el = popRef.current;
    const h = el ? el.getBoundingClientRect().height : 180;
    let left = anchor ? anchor.right - 40 : Math.round((containerWidth - width) / 2);
    let originX = 'left';
    if (anchor && left + width > containerWidth - margin) {
      left = Math.max(margin, containerWidth - width - margin);
      originX = 'right';
    }
    left = Math.max(margin, Math.min(left, Math.max(margin, containerWidth - width - margin)));

    let top = anchor ? anchor.top + 6 : 64;
    let originY = 'top';
    if (top + h > containerHeight - margin) {
      top = anchor ? Math.max(margin, anchor.bottom - h) : Math.max(margin, containerHeight - h - margin);
      originY = 'bottom';
    }
    top = Math.max(margin, Math.min(top, Math.max(margin, containerHeight - h - margin)));
    setPos({ left: Math.round(left), top: Math.round(top), origin: `${originY} ${originX}` });
  }, [anchor, containerWidth, containerHeight, options.length]);

  useEffect(() => {
    if (presence !== 'closing') inputRef.current?.focus();
  }, [presence]);

  return (
    <div
      ref={popRef}
      className="yab-overlay yab-overlay--pin"
      data-state={presence}
      style={{ left: pos.left, top: pos.top, transformOrigin: pos.origin }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="yab-menu-surface" style={{ width, borderRadius: 14 }}>
        <div className="yab-menu-search yab-menu-search--top">
          <Tag size={12} strokeWidth={2} />
          <input
            ref={inputRef}
            className="yab-menu-search__input"
            value={query}
            placeholder={t('yab.pinSearch')}
            onChange={(e) => onQueryChange(e.target.value)}
            onCompositionStart={() => onComposingChange(true)}
            onCompositionEnd={() => onComposingChange(false)}
          />
        </div>
        <div className="yab-menu-scroll" style={{ maxHeight: 260 }}>
          {options.map((opt, idx) =>
            opt.kind === 'category' ? (
              <div
                key={opt.group.id}
                className={clsx('yab-menu-row', idx === selection && 'yab-menu-row--hi')}
                onMouseEnter={() => acceptsHover() && onHighlight(idx)}
                onClick={() => onActivate(idx)}
              >
                <span className="yab-menu-row__lead">
                  <span
                    className="yab-col__dot"
                    style={{
                      width: 9,
                      height: 9,
                      background: yabCategoryDotColor(opt.group.color, opt.index, dark),
                      opacity: 1,
                      filter: 'none',
                    }}
                  />
                </span>
                <span className="yab-menu-row__title">{opt.group.name}</span>
                <Check size={13} strokeWidth={2.2} style={{ opacity: opt.isMember ? 1 : 0 }} />
              </div>
            ) : (
              <div
                key="create"
                className={clsx('yab-menu-row', idx === selection && 'yab-menu-row--hi')}
                onMouseEnter={() => acceptsHover() && onHighlight(idx)}
                onClick={() => onActivate(idx)}
              >
                <span className="yab-menu-row__lead">
                  <Plus size={13} strokeWidth={2} />
                </span>
                <span className="yab-menu-row__title">{t('yab.pinNew', { name: opt.name })}</span>
              </div>
            ),
          )}
        </div>
      </div>
    </div>
  );
}

// ───────────────────────── Transform Panel (Shift tap / Ctrl+T) ─────────────────────────

export function TransformPanelView({
  subject,
  subjectText,
  transforms,
  selection,
  query,
  ctrlHeld,
  subMenuOpen,
  subMenuSelection,
  subMenuQuery,
  defaultId,
  presence = 'open',
  anchor,
  colBounds,
  containerWidth,
  containerHeight,
  acceptsHover,
  onQueryChange,
  onHighlight,
  onRun,
  onCopy,
  onToggleDefault,
  onSubMenuHighlight,
  onSubMenuQueryChange,
  onToggleSubMenu,
  onBack,
  onComposingChange,
}: {
  subject: ClipItem;
  subjectText: string | null | undefined;
  transforms: YabTransform[];
  selection: number;
  query: string;
  ctrlHeld: boolean;
  subMenuOpen: boolean;
  subMenuSelection: number;
  subMenuQuery: string;
  defaultId: string | null;
  presence?: FluidPresenceState;
  anchor: YabAnchorRect | null;
  colBounds: { left: number; right: number } | null;
  containerWidth: number;
  containerHeight: number;
  acceptsHover: () => boolean;
  onQueryChange: (v: string) => void;
  onHighlight: (idx: number) => void;
  onRun: (tr: YabTransform) => void;
  onCopy: (tr: YabTransform) => void;
  onToggleDefault: (tr: YabTransform) => void;
  onSubMenuHighlight: (idx: number) => void;
  onSubMenuQueryChange: (v: string) => void;
  onToggleSubMenu: () => void;
  onBack: () => void;
  onComposingChange: (composing: boolean) => void;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const subInputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const active = transforms[selection];
  const isDefault = !!active && active.id === defaultId;
  const panelW = Math.min(344, Math.max(280, containerWidth - 16));
  const margin = 8;

  const [pos, setPos] = useState<{ left: number; top: number; origin: string }>(() => ({
    left: Math.max(margin, Math.round((containerWidth - panelW) / 2)),
    top: margin,
    origin: 'top center',
  }));

  // 1:1 复刻 PanelController.updateTransforms：多列时像子菜单紧贴聚焦列右侧（缩进 12px，放不下翻左侧），单列居中，纵向对齐选中行上方 8px
  useLayoutEffect(() => {
    const el = panelRef.current;
    const h = el ? el.getBoundingClientRect().height : Math.min(380, containerHeight - margin * 2);
    let left: number;
    let originX = 'center';
    if (colBounds && containerWidth > panelW + 40) {
      left = colBounds.right - 12;
      originX = 'left';
      if (left + panelW > containerWidth - margin) {
        left = colBounds.left - panelW + 12;
        originX = 'right';
      }
      left = Math.max(margin, Math.min(left, Math.max(margin, containerWidth - panelW - margin)));
    } else {
      left = Math.max(margin, Math.round((containerWidth - panelW) / 2));
      originX = 'center';
    }

    let top = anchor ? anchor.top - 8 : Math.round((containerHeight - h) / 2);
    let originY = 'top';
    if (top + h > containerHeight - margin) {
      top = containerHeight - margin - h;
      originY = 'bottom';
    }
    top = Math.max(margin, Math.min(top, Math.max(margin, containerHeight - h - margin)));
    setPos({ left: Math.round(left), top: Math.round(top), origin: `${originY} ${originX}` });
  }, [anchor, colBounds, containerWidth, containerHeight, panelW, transforms.length, query]);

  useEffect(() => {
    if (presence === 'closing') return;
    if (subMenuOpen) subInputRef.current?.focus();
    else inputRef.current?.focus();
  }, [presence, subMenuOpen]);

  useEffect(() => {
    rowRefs.current[selection]?.scrollIntoView({ block: 'nearest' });
  }, [selection]);

  const title = (subject.preview ?? subject.files[0] ?? t(`yab.kind.${classifyItem(subject, subjectText)}`)).replace(/\s+/g, ' ').trim();
  const countText = t('yab.transformsCount', { count: transforms.length });
  const subtitle = subject.sourceApp ? `${subject.sourceApp} · ${countText}` : countText;

  const subItems = useMemo(() => {
    if (!active) return [];
    const base = [
      {
        id: 'default',
        group: 0,
        label: isDefault ? t('yab.trClearDefault') : t('yab.trSetDefault'),
        icon: isDefault ? <X size={13} strokeWidth={1.8} /> : <ArrowUpToLine size={13} strokeWidth={1.8} />,
        keys: [] as string[],
        run: () => onToggleDefault(active),
      },
      {
        id: 'run',
        group: 1,
        label: t('yab.paste'),
        icon: <ArrowDownToLine size={13} strokeWidth={1.8} />,
        keys: ['↵'],
        run: () => onRun(active),
      },
      ...(active.outputText !== null || active.canCopy
        ? [
            {
              id: 'copy',
              group: 1,
              label: t('yab.trCopy'),
              icon: <Copy size={13} strokeWidth={1.8} />,
              keys: [MOD_KEY, 'C'],
              run: () => onCopy(active),
            },
          ]
        : []),
    ];
    const q = subMenuQuery.trim().toLowerCase();
    return q ? base.filter((it) => it.label.toLowerCase().includes(q)) : base;
  }, [active, isDefault, subMenuQuery, t, onToggleDefault, onRun, onCopy]);

  const scrollMax = Math.max(112, containerHeight - 196);

  return (
    <div
      ref={panelRef}
      className="yab-overlay yab-overlay--transforms"
      data-state={presence}
      style={{ left: pos.left, top: pos.top, width: panelW, transformOrigin: pos.origin }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="yab-menu-surface yab-menu-surface--transform" style={{ width: panelW }}>
        {/* 隐藏输入承载键盘过滤与中文输入法组合 */}
        <input
          ref={inputRef}
          aria-label={t('yab.transform')}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onCompositionStart={() => onComposingChange(true)}
          onCompositionEnd={() => onComposingChange(false)}
          style={{ position: 'absolute', opacity: 0, width: 1, height: 1, pointerEvents: 'none' }}
        />

        <div className="yab-tr-header">
          <span className="yab-row__slot" style={{ width: 22, height: 22 }}>
            <RowIcon item={subject} fullText={subjectText} />
          </span>
          <div className="yab-tr-header__meta">
            <div className="yab-tr-header__title">{title}</div>
            <div className="yab-tr-header__sub">{subtitle}</div>
          </div>
        </div>

        {query && (
          <div className="yab-tr-query">
            <Search size={12} strokeWidth={2} />
            <span className="yab-tr-query__text">{query}</span>
            <span className="yab-tr-query__caret" />
          </div>
        )}

        <div className="yab-menu-scroll" style={{ maxHeight: scrollMax }}>
          {transforms.length === 0 ? (
            <div className="yab-col__empty" style={{ padding: '16px 10px' }}>
              {t('yab.transformsEmpty', { query })}
            </div>
          ) : (
            transforms.map((tr, idx) => {
              const showSection = idx === 0 || transforms[idx - 1]!.section !== tr.section;
              return (
                <div key={tr.id}>
                  {showSection && (
                    <div className="yab-tr-section">
                      {tr.sectionIcon && (
                        <span className="yab-tr-section__icon">
                          <TransformSectionIcon icon={tr.sectionIcon} />
                        </span>
                      )}
                      <span className="yab-tr-section__title">{tr.sectionTitle}</span>
                    </div>
                  )}
                  <div
                    ref={(el) => {
                      rowRefs.current[idx] = el;
                    }}
                    className={clsx('yab-menu-row', idx === selection && 'yab-menu-row--hi')}
                    onMouseEnter={() => {
                      if (!subMenuOpen && acceptsHover()) onHighlight(idx);
                    }}
                    onClick={() => {
                      if (subMenuOpen) {
                        onToggleSubMenu();
                        return;
                      }
                      onHighlight(idx);
                      onRun(tr);
                    }}
                  >
                    <span className="yab-menu-row__title yab-menu-row__title--keep">{tr.title}</span>
                    <span className="yab-menu-row__spacer" />
                    {tr.hint && (
                      <span className={clsx('yab-menu-row__hint', tr.isPlain && 'yab-menu-row__hint--plain')}>
                        {tr.hint}
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {active && (
          <div className="yab-tr-result">
            {active.outputText === null && active.resultIcon ? (
              <>
                <div className="yab-tr-result__tile">
                  <TransformResultIcon icon={active.resultIcon} />
                </div>
                <div className="yab-tr-result__meta">
                  <div className="yab-tr-result__primary">{active.resultTitle ?? active.title}</div>
                  {(active.resultSubtitle ?? active.hint) && (
                    <div className="yab-tr-result__sub">{active.resultSubtitle ?? active.hint}</div>
                  )}
                </div>
              </>
            ) : (
              <>
                {active.swatchHex && <div className="yab-tr-result__swatch" style={{ background: active.swatchHex }} />}
                <div className={clsx('yab-tr-result__text', active.isPlain && 'yab-tr-result__text--plain')}>
                  {active.outputText ?? active.hint}
                </div>
              </>
            )}
          </div>
        )}

        <div className="yab-tr-footer">
          <span className="yab-hint-item" onClick={() => active && onRun(active)} style={{ cursor: 'pointer' }}>
            <Keycap label="↵" />
            <span>{t('yab.paste')}</span>
          </span>
          {(active?.outputText !== null || active?.canCopy) && (
            <span className="yab-hint-item" onClick={() => active && onCopy(active)} style={{ cursor: 'pointer' }}>
              <Keycaps keys={[MOD_KEY, 'C']} />
              <span>{t('yab.trCopy')}</span>
            </span>
          )}
          <span className="yab-tr-footer__spacer" />
          <span
            className="yab-tr-back-swap"
            onClick={ctrlHeld ? onToggleSubMenu : onBack}
            style={{ cursor: 'pointer' }}
          >
            <span className={clsx('yab-hint-item yab-tr-back-swap__item', !ctrlHeld && 'yab-tr-back-swap__item--on')}>
              <Keycap label="←" />
              <span>{t('yab.back')}</span>
            </span>
            <span
              className={clsx(
                'yab-hint-item yab-tr-back-swap__item yab-tr-back-swap__item--alt',
                ctrlHeld && 'yab-tr-back-swap__item--on',
              )}
            >
              <Keycaps keys={[MOD_KEY, 'K']} />
              <span>{t('yab.actions')}</span>
            </span>
          </span>

          {subMenuOpen && (
            <div className="yab-menu-surface yab-tr-submenu" onContextMenu={(e) => e.preventDefault()}>
              {subItems.length === 0 ? (
                <div className="yab-menu-row" style={{ color: 'var(--yab-text-secondary)' }}>
                  {t('yab.actionsNone')}
                </div>
              ) : (
                subItems.map((it, idx) => (
                  <div key={it.id}>
                    {idx > 0 && subItems[idx - 1]!.group !== it.group && <div className="yab-menu-sep" />}
                    <div
                      className={clsx('yab-menu-row', idx === subMenuSelection && 'yab-menu-row--hi')}
                      onMouseEnter={() => acceptsHover() && onSubMenuHighlight(idx)}
                      onClick={it.run}
                    >
                      <span className="yab-menu-row__lead">{it.icon}</span>
                      <span className="yab-menu-row__title">{it.label}</span>
                      <Keycaps keys={it.keys} />
                    </div>
                  </div>
                ))
              )}
              <div className="yab-menu-search yab-menu-search--bottom">
                <Search size={12} strokeWidth={2} />
                <input
                  ref={subInputRef}
                  className="yab-menu-search__input"
                  value={subMenuQuery}
                  placeholder={t('yab.actionsSearch')}
                  onChange={(e) => onSubMenuQueryChange(e.target.value)}
                  onCompositionStart={() => onComposingChange(true)}
                  onCompositionEnd={() => onComposingChange(false)}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ───────────────────────── Item Right-Click Context Menu ─────────────────────────

export function ContextMenuView({
  x,
  y,
  containerWidth,
  containerHeight,
  entries,
  selection,
  presence = 'open',
  acceptsHover,
  onHighlight,
  onActivate,
}: {
  x: number;
  y: number;
  containerWidth: number;
  containerHeight: number;
  entries: YabActionEntry[];
  selection: number;
  presence?: FluidPresenceState;
  acceptsHover: () => boolean;
  onHighlight: (idx: number) => void;
  onActivate: (idx: number) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const margin = 8;
  const menuWidth = 248;
  const maxScrollHeight = Math.max(140, containerHeight - margin * 2 - 14);

  const [pos, setPos] = useState<{ left: number; top: number; origin: string }>(() => ({
    left: Math.max(margin, Math.min(x, Math.max(margin, containerWidth - menuWidth - margin))),
    top: Math.max(margin, y),
    origin: 'top left',
  }));

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const w = rect.width || menuWidth;
    const h = rect.height || 260;

    let left = x;
    let originX = 'left';
    if (x + w > containerWidth - margin) {
      left = Math.max(margin, x - w);
      originX = 'right';
    }
    left = Math.max(margin, Math.min(left, Math.max(margin, containerWidth - w - margin)));

    let top = y;
    let originY = 'top';
    if (y + h > containerHeight - margin) {
      top = Math.max(margin, y - h);
      originY = 'bottom';
    }
    top = Math.max(margin, Math.min(top, Math.max(margin, containerHeight - h - margin)));

    setPos({ left: Math.round(left), top: Math.round(top), origin: `${originY} ${originX}` });
  }, [x, y, containerWidth, containerHeight, entries.length]);

  useEffect(() => {
    rowRefs.current[selection]?.scrollIntoView({ block: 'nearest' });
  }, [selection]);

  return (
    <div
      ref={menuRef}
      role="menu"
      className="yab-overlay yab-overlay--ctx"
      data-state={presence}
      style={{ left: pos.left, top: pos.top, transformOrigin: pos.origin }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="yab-menu-surface" style={{ width: menuWidth }}>
        <div className="yab-menu-scroll" style={{ maxHeight: maxScrollHeight }}>
          {entries.map((entry, idx) => {
            const showSep = idx > 0 && entries[idx - 1]!.group !== entry.group;
            return (
              <div key={entry.id}>
                {showSep && <div className="yab-menu-sep" />}
                <div
                  ref={(el) => {
                    rowRefs.current[idx] = el;
                  }}
                  role="menuitem"
                  className={clsx(
                    'yab-menu-row',
                    idx === selection && 'yab-menu-row--hi',
                    entry.danger && 'yab-menu-row--danger',
                  )}
                  onMouseEnter={() => acceptsHover() && onHighlight(idx)}
                  onClick={() => onActivate(idx)}
                >
                  <span className="yab-menu-row__lead">
                    <ActionIcon kind={entry.icon} />
                  </span>
                  <span className="yab-menu-row__title">{entry.label}</span>
                  <Keycaps keys={entry.keys} />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
