// 设置页（规格 06 §6.2）：iOS 设置那种分组卡片。
// 按分类懒加载各领域面板（搜索时按需全部挂载并自动重过滤），避免主窗口打开设置时一次性解析全部 24 组子面板。

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  ClipboardList,
  Crop,
  Gauge,
  HardDrive,
  Hourglass,
  Info,
  Keyboard,
  Languages,
  type LucideIcon,
  Palette,
  PanelTop,
  Plug,
  Puzzle,
  RefreshCw,
  ScanText,
  ScrollText,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  StickyNote,
  TextSelect,
  Video,
  Wifi,
} from 'lucide-react';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { UI_LANGUAGE_NAMES, UI_LANGUAGES } from '@/i18n';
import { system } from '@/lib/ipc/system';
import { playEntranceAnimation, useMotionStore } from '@/lib/motion';
import { useSettings, useSettingsStore } from '@/lib/settings';
import type { HotkeyAction, Permissions, Settings } from '@/lib/types';
import { ZhHeading } from '@/lib/typography';
import { Button, SearchField, Select, Switch } from '@/ui/controls';
import { Collapsible } from '@/ui/controls/collapsible';
import { notify } from '@/ui/host';

import { Group, Row, sectionOf, SettingsSectionContext } from './settingsParts';
import { UpdateBanner, UpdateDialog, useUpdate } from './UpdateDialog';

const LazyCaptureRecordSection = lazy(() => import('./settings/CaptureRecordSection'));
const LazyOcrSettingsSection = lazy(() => import('./settings/OcrSettingsSection'));
const LazyTranslateSettingsGroups = lazy(() =>
  import('./TranslateSettings').then((m) => ({ default: m.TranslateSettingsGroups })),
);
const LazyAiSettingsGroups = lazy(() =>
  import('./AiSettings').then((m) => ({ default: m.AiSettingsGroups })),
);
const LazyMcpSettingsGroup = lazy(() =>
  import('./McpSettings').then((m) => ({ default: m.McpSettingsGroup })),
);
const LazyClipboardSettingsSection = lazy(() => import('./settings/ClipboardSettingsSection'));
const LazyNotesSettingsSection = lazy(() => import('./settings/NotesSettingsSection'));
const LazyIslandInputSettingsSection = lazy(() => import('./settings/IslandInputSettingsSection'));
const LazyScreenRecordSettingsGroups = lazy(() =>
  import('./ScreenRecordSettingsGroups').then((m) => ({ default: m.ScreenRecordSettingsGroups })),
);
const LazyPluginsSettingsGroup = lazy(() =>
  import('./PluginsSettings').then((m) => ({ default: m.PluginsSettingsGroup })),
);
const LazyHotkeysSettingsSection = lazy(() => import('./settings/HotkeysSettingsSection'));
const LazySystemSettingsSection = lazy(() => import('./settings/SystemSettingsSection'));
const LazyMemoryPerformancePanel = lazy(() =>
  import('./MemoryPerformancePanel').then((m) => ({ default: m.MemoryPerformancePanel })),
);
const LazyDeveloperSettingsSection = lazy(() => import('./settings/DeveloperSettingsSection'));

const SECTIONS = [
  'general',
  'permissions',
  'capture',
  'longshot',
  'record',
  'ocr',
  'translate',
  'selection',
  'ai',
  'mcp',
  'network',
  'clipboard',
  'notes',
  'inputStats',
  'island',
  'screenRecord',
  'plugins',
  'hotkeys',
  'appearance',
  'storage',
  'performance',
  'update',
  'developer',
  'about',
] as const;
type Section = (typeof SECTIONS)[number];

/** 左边栏每个分类的图标和底色（像 macOS 的系统设置：彩色圆角方块里一个白色图标） */
const SECTION_ICON: Record<Section, [LucideIcon, string]> = {
  general: [Settings2, '#8e8e93'],
  permissions: [ShieldCheck, '#007aff'],
  capture: [Crop, '#0a84ff'],
  longshot: [ScrollText, '#5856d6'],
  record: [Video, '#ff3b30'],
  ocr: [ScanText, '#34c759'],
  translate: [Languages, '#00a6b4'],
  selection: [TextSelect, '#32ade6'],
  ai: [Sparkles, '#af52de'],
  mcp: [Plug, '#7d5cf0'],
  network: [Wifi, '#007aff'],
  clipboard: [ClipboardList, '#ff9500'],
  notes: [StickyNote, '#f0b429'],
  inputStats: [Activity, '#2f6fed'],
  island: [PanelTop, '#1c1c1e'],
  screenRecord: [Hourglass, '#5e5ce6'],
  plugins: [Puzzle, '#34c759'],
  hotkeys: [Keyboard, '#636366'],
  appearance: [Palette, '#ff2d55'],
  storage: [HardDrive, '#8e8e93'],
  performance: [Gauge, '#34c759'],
  update: [RefreshCw, '#30b158'],
  developer: [SlidersHorizontal, '#5856d6'],
  about: [Info, '#8e8e93'],
};

function SectionIcon({ section, large }: { section: Section; large?: boolean }) {
  const [Icon, color] = SECTION_ICON[section];
  return (
    <span className={large ? 'set-icon set-icon--lg' : 'set-icon'} style={{ '--tile': color } as React.CSSProperties}>
      <Icon size={large ? 24 : 14} strokeWidth={2} />
    </span>
  );
}

function isSection(s: string | null | undefined): s is Section {
  return !!s && (SECTIONS as readonly string[]).includes(s);
}

function resolveSection(raw: string | null | undefined): Section {
  if (!raw) return 'general';
  if (isSection(raw)) return raw;
  const mapped = sectionOf(raw);
  return isSection(mapped) ? mapped : 'general';
}

export function SettingsPage({
  section,
  sectionSeq = 0,
  onReplayNotesOnboarding,
  onReplayScreenTimeOnboarding,
  onOpenUpdateDialog,
  onOpenWhatsNew,
}: {
  section: string | null;
  sectionSeq?: number;
  onReplayNotesOnboarding?: () => void;
  onReplayScreenTimeOnboarding?: () => void;
  onOpenUpdateDialog?: () => void;
  onOpenWhatsNew?: () => void;
}) {
  const { t } = useTranslation();
  const settings = useSettings();
  const update = useSettingsStore((s) => s.update);
  const scroller = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();

  const [current, setCurrent] = useState<Section>(() => resolveSection(section));
  const prevSectionRef = useRef<Section>(current);
  const [query, setQuery] = useState('');
  const [hitSections, setHitSections] = useState<Set<string> | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searching = query.trim() !== '';

  const needAppInfo =
    searching ||
    current === 'capture' ||
    current === 'ocr' ||
    current === 'storage' ||
    current === 'update' ||
    current === 'about';
  const needHotkeys = searching || current === 'hotkeys' || current === 'notes';

  const info = useQuery({ queryKey: ['app-info'], queryFn: system.appInfo, enabled: needAppInfo });
  const hotkeys = useQuery({ queryKey: ['hotkeys'], queryFn: system.hotkeys, enabled: needHotkeys });
  const { status: upd, prompt } = useUpdate();
  const [updOpen, setUpdOpen] = useState(false);
  const openUpdateDialog = () => (onOpenUpdateDialog ? onOpenUpdateDialog() : setUpdOpen(true));
  // macOS 的屏幕录制 / 辅助功能权限；别的平台两项都是 null，不显示这一组。
  const perms = useQuery({ queryKey: ['permissions'], queryFn: system.permissions, refetchOnWindowFocus: true });
  const permRows = (['screenCapture', 'accessibility'] as (keyof Permissions)[]).filter((k) => perms.data?.[k] != null);

  const pendingAnchorRef = useRef<string | null>(section && !isSection(section) ? section : null);
  useEffect(() => {
    if (!section) return;
    const nextSec = resolveSection(section);
    pendingAnchorRef.current = !isSection(section) ? section : null;
    setQuery('');
    setCurrent(nextSec);
  }, [section, sectionSeq]);

  useEffect(() => {
    if (!pendingAnchorRef.current) {
      scroller.current?.scrollTo({ top: 0 });
    }
    const prev = prevSectionRef.current;
    prevSectionRef.current = current;
    if (prev !== current && listRef.current) {
      const prevIdx = SECTIONS.indexOf(prev);
      const nextIdx = SECTIONS.indexOf(current);
      const dir = nextIdx >= prevIdx ? 1 : -1;
      const { config, playbackRate } = useMotionStore.getState();
      const dur = Math.round((config.tabDuration * config.tabSpeed) / playbackRate);
      playEntranceAnimation(
        listRef.current,
        [
          { opacity: 0, transform: `translate3d(0, ${dir * config.tabOffset}px, 0)` },
          { opacity: 1, transform: 'translate3d(0, 0, 0)' },
        ],
        { duration: dur, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      );
    }
  }, [current]);

  // 等待 settings 就绪且目标懒加载大类完成挂载后，对齐平滑滚到子分组锚点并轻柔闪环提示
  const settingsReady = Boolean(settings);
  useEffect(() => {
    const targetAnchor = pendingAnchorRef.current;
    if (!settingsReady || !targetAnchor) return;
    if (current !== resolveSection(targetAnchor)) return;
    let raf1 = 0;
    let raf2 = 0;
    let clearTimer: number | null = null;
    let flashedEl: HTMLElement | null = null;
    let observer: MutationObserver | null = null;

    const tryScroll = (): boolean => {
      const anchor = document.getElementById(`set-${targetAnchor}`);
      if (!anchor) return false;
      pendingAnchorRef.current = null;
      observer?.disconnect();
      observer = null;
      raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          const reduced =
            document.documentElement.dataset.reducedMotion === 'true' ||
            window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          anchor.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
          flashedEl = anchor;
          anchor.classList.remove('is-anchor-flash');
          void anchor.offsetWidth;
          anchor.classList.add('is-anchor-flash');
          clearTimer = window.setTimeout(() => {
            anchor.classList.remove('is-anchor-flash');
            flashedEl = null;
          }, 1250);
        });
      });
      return true;
    };

    if (!tryScroll() && listRef.current && typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(() => {
        tryScroll();
      });
      observer.observe(listRef.current, { childList: true, subtree: true });
    }
    return () => {
      observer?.disconnect();
      if (raf1) window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
      if (clearTimer !== null) window.clearTimeout(clearTimer);
      flashedEl?.classList.remove('is-anchor-flash');
    };
  }, [section, sectionSeq, current, settingsReady]);

  // 搜索：有字时挂载全部懒加载分类并监听异步到达的 DOM 节点自动重过滤
  useLayoutEffect(() => {
    const root = listRef.current;
    const runFilter = () => {
      const found = filterSettings(root, query);
      setHitSections((prev) => (sameSet(prev, found) ? prev : found));
    };
    runFilter();
    if (!searching || !root || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(runFilter);
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [query, searching, settings, permRows.length, info.data]);

  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 });
  }, [query]);

  // ⌘F / Ctrl+F 跳到搜索框
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (!settings) return null;
  const set = (mutate: (d: Settings) => void) => {
    update(mutate).catch(notify.error);
  };
  const setHotkey = (action: HotkeyAction, accel: string) => {
    update((d) => {
      d.hotkeys[action] = accel;
    })
      .then(() => window.setTimeout(() => void qc.invalidateQueries({ queryKey: ['hotkeys'] }), 300))
      .catch(notify.error);
  };

  const show = (...tabs: Section[]) => searching || tabs.includes(current);

  return (
    <section className="page settings-page">
      {/* 左：分类列表（彩色图标）；右：按需懒加载选中的那一类 */}
      <aside className="settings-side">
        <h1 className="settings-side__title">{t('nav.settings')}</h1>
        <SearchField
          ref={searchRef}
          className="settings-side__search"
          value={query}
          placeholder={t('settings.search.placeholder')}
          onChange={(v) => {
            if (v) pendingAnchorRef.current = null;
            setQuery(v);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && query) {
              e.stopPropagation();
              setQuery('');
            }
          }}
        />
        <nav className="settings-side__list">
          {SECTIONS.filter((s) => s !== 'permissions' || permRows.length > 0).map((s) => (
            <button
              key={s}
              type="button"
              className="settings-side__item"
              data-active={!searching && current === s}
              data-dim={searching && !hitSections?.has(s)}
              onClick={() => {
                pendingAnchorRef.current = null;
                setQuery('');
                setCurrent(s);
              }}
            >
              <SectionIcon section={s} />
              <span className="cn-truncate">{t(`settings.section.${s}`)}</span>
            </button>
          ))}
        </nav>
      </aside>
      <div ref={scroller} className="settings-main">
        {searching ? (
          <header className="settings-main__head">
            <span className="set-icon set-icon--lg" style={{ '--tile': '#8e8e93' } as React.CSSProperties}>
              <Search size={24} strokeWidth={2} />
            </span>
            <div>
              <ZhHeading as="h2">{t('settings.search.title')}</ZhHeading>
              <p>
                {hitSections?.size
                  ? t('settings.search.desc', { query: query.trim() })
                  : t('settings.search.empty', { query: query.trim() })}
              </p>
            </div>
          </header>
        ) : (
          <header className="settings-main__head">
            <SectionIcon section={current} large />
            <div>
              <ZhHeading as="h2">{t(`settings.section.${current}`)}</ZhHeading>
              <p>{t(`settings.sectionDesc.${current}`)}</p>
            </div>
          </header>
        )}
        <SettingsSectionContext.Provider value={searching ? null : current}>
          <div ref={listRef} className="settings" data-searching={searching}>
            <Collapsible open={!!(prompt && upd)}>
              {upd && <UpdateBanner status={upd} onOpen={openUpdateDialog} />}
            </Collapsible>

            {show('general') && (
              <Group id="general" title={t('settings.section.general')}>
                <Row title={t('settings.general.autoStart')}>
                  <Switch checked={settings.general.autoStart} onChange={(v) => set((d) => void (d.general.autoStart = v))} />
                </Row>
                <Row title={t('settings.general.closeToTray')} desc={t('settings.general.closeToTrayDesc')}>
                  <Switch checked={settings.general.closeToTray} onChange={(v) => set((d) => void (d.general.closeToTray = v))} />
                </Row>
                <Row title={t('settings.general.language')}>
                  <Select
                    value={settings.general.language}
                    options={[
                      { value: 'system', label: t('settings.general.languageSystem') },
                      ...UI_LANGUAGES.map((l) => ({ value: l, label: UI_LANGUAGE_NAMES[l] })),
                    ]}
                    onChange={(v) => set((d) => void (d.general.language = v))}
                  />
                </Row>
                <Row title={t('settings.general.offline')} desc={t('settings.general.offlineDesc')}>
                  <Switch checked={settings.general.offlineMode} onChange={(v) => set((d) => void (d.general.offlineMode = v))} />
                </Row>
              </Group>
            )}

            {show('permissions') && permRows.length > 0 && (
              <Group id="permissions" title={t('settings.section.permissions')} note={t('settings.permissions.note')}>
                {permRows.map((k) => {
                  const name = k === 'screenCapture' ? 'screen' : 'accessibility';
                  return (
                    <Row key={k} title={t(`settings.permissions.${name}`)} desc={t(`settings.permissions.${name}Desc`)}>
                      {perms.data?.[k] ? (
                        <span className="set-row__ok">{t('settings.permissions.granted')}</span>
                      ) : (
                        <Button size="sm" onClick={() => void system.requestPermission(k).catch(notify.error)}>
                          {t('settings.permissions.grant')}
                        </Button>
                      )}
                    </Row>
                  );
                })}
              </Group>
            )}

            {show('capture', 'record', 'longshot') && (
              <Suspense fallback={null}>
                <LazyCaptureRecordSection
                  settings={settings}
                  set={set}
                  infoData={info.data}
                  mediaEnabled={show('record')}
                />
              </Suspense>
            )}

            {show('ocr') && (
              <Suspense fallback={null}>
                <LazyOcrSettingsSection settings={settings} set={set} infoData={info.data} />
              </Suspense>
            )}

            {show('translate', 'selection', 'network') && (
              <Suspense fallback={null}>
                <LazyTranslateSettingsGroups settings={settings} set={set} />
              </Suspense>
            )}

            {show('ai') && (
              <Suspense fallback={null}>
                <LazyAiSettingsGroups settings={settings} set={set} />
              </Suspense>
            )}

            {show('mcp') && (
              <Suspense fallback={null}>
                <LazyMcpSettingsGroup settings={settings} set={set} />
              </Suspense>
            )}

            {show('clipboard') && (
              <Suspense fallback={null}>
                <LazyClipboardSettingsSection settings={settings} set={set} permsData={perms.data} />
              </Suspense>
            )}

            {show('notes') && (
              <Suspense fallback={null}>
                <LazyNotesSettingsSection
                  settings={settings}
                  set={set}
                  hotkeysData={hotkeys.data}
                  setHotkey={setHotkey}
                  onReplayNotesOnboarding={onReplayNotesOnboarding}
                />
              </Suspense>
            )}

            {show('island', 'inputStats') && (
              <Suspense fallback={null}>
                <LazyIslandInputSettingsSection settings={settings} set={set} />
              </Suspense>
            )}

            {show('screenRecord') && (
              <Suspense fallback={null}>
                <LazyScreenRecordSettingsGroups
                  settings={settings}
                  set={set}
                  onJumpSection={(target) => {
                    pendingAnchorRef.current = null;
                    setQuery('');
                    setCurrent(target);
                  }}
                  onReplayOnboarding={onReplayScreenTimeOnboarding}
                />
              </Suspense>
            )}

            {show('plugins') && (
              <Suspense fallback={null}>
                <LazyPluginsSettingsGroup settings={settings} set={set} />
              </Suspense>
            )}

            {show('hotkeys') && (
              <Suspense fallback={null}>
                <LazyHotkeysSettingsSection
                  settings={settings}
                  set={set}
                  hotkeysData={hotkeys.data}
                  setHotkey={setHotkey}
                />
              </Suspense>
            )}

            {show('appearance', 'storage', 'update', 'about') && (
              <Suspense fallback={null}>
                <LazySystemSettingsSection
                  settings={settings}
                  set={set}
                  infoData={info.data}
                  upd={upd}
                  openUpdateDialog={openUpdateDialog}
                  onOpenWhatsNew={onOpenWhatsNew}
                />
              </Suspense>
            )}

            {show('performance') && (
              <Suspense fallback={null}>
                <LazyMemoryPerformancePanel active={current === 'performance' && !searching} />
              </Suspense>
            )}

            {show('developer') && (
              <Suspense fallback={null}>
                <LazyDeveloperSettingsSection settings={settings} set={set} />
              </Suspense>
            )}
          </div>
        </SettingsSectionContext.Provider>
      </div>
      {!onOpenUpdateDialog && upd && <UpdateDialog status={upd} open={updOpen} onClose={() => setUpdOpen(false)} />}
    </section>
  );
}

/** 按搜索词藏掉对不上的行和分组（直接改 DOM 上的标记，不动各个设置项自己的渲染）。
 *  返回有命中的分类；没有搜索词时全部恢复、返回 null */
function filterSettings(root: HTMLElement | null, query: string): Set<string> | null {
  if (!root) return null;
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hits = new Set<string>();
  for (const group of root.querySelectorAll<HTMLElement>('.set-group')) {
    const head = (group.dataset.search ?? '').toLowerCase();
    const headHit = words.length > 0 && words.every((w) => head.includes(w));
    let any = false;
    const card = group.querySelector('.set-card');
    for (const item of card ? [...card.children] : []) {
      const el = item as HTMLElement;
      const label = (el.querySelector('.set-row__label') ?? el).textContent?.toLowerCase() ?? '';
      const ok = !words.length || headHit || words.every((w) => head.includes(w) || label.includes(w));
      el.classList.toggle('set-miss', !ok);
      any ||= ok;
    }
    group.classList.toggle('set-miss', words.length > 0 && !any);
    if (words.length && any && group.dataset.section) hits.add(group.dataset.section);
  }
  return words.length ? hits : null;
}

function sameSet(a: Set<string> | null, b: Set<string> | null) {
  if (!a || !b) return a === b;
  return a.size === b.size && [...a].every((x) => b.has(x));
}
