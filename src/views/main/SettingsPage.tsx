// 设置页（规格 06 §6.2）：iOS 设置那种分组卡片。
// 分组：通用 · 截图 · 长截图 · 文字识别 · 翻译 · 剪贴板 · 快捷键 · 外观 · 存储 · 关于

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  Check,
  ClipboardList,
  Cloud,
  Crop,
  ExternalLink,
  FolderOpen,
  Gauge,
  HardDrive,
  Hourglass,
  Info,
  Keyboard,
  Languages,
  ListChecks,
  type LucideIcon,
  Palette,
  PanelTop,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  ScanText,
  Search,
  ScrollText,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  StickyNote,
  TextSelect,
  Video,
  Volume2,
  Wifi,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { UI_LANGUAGE_NAMES, UI_LANGUAGES } from '@/i18n';
import { formatBytes, relativeTime } from '@/lib/format';
import { broadcast, useEvent } from '@/lib/events';
import { clipboard, inputStats, notes, ocr, record, screenRecord, system, update as updater } from '@/lib/ipc';
import { accelLabel, isMac } from '@/lib/platform';
import { useSettings, useSettingsStore } from '@/lib/settings';
import { currentVisuals } from '@/lib/theme';
import type { EngineStatus, HardwareFinish, HotkeyAction, KeyboardLayoutPreset, MediaKind, MouseShapePreset, NoteColor, NoteDockEdge, NoteDockStyle, NoteManagerLayout, NotePresetColor, PaddleDownload, Permissions, Settings } from '@/lib/types';
import { BrandMark } from '@/ui/BrandMark';
import { MotionTuningPanel } from '@/ui/MotionTuningPanel';
import { playEntranceAnimation, useMotionStore } from '@/lib/motion';
import { ZhHeading } from '@/lib/typography';
import { InputHardwareSettingsPanel } from '@/views/input-stats/InputHardwareSettingsPanel';
import { playNoteReminderChime } from '@/views/notes/noteSound';
import { Button, Collapsible, SearchField, Segmented, Select, Slider, Switch, TextField } from '@/ui/controls';
import { HotkeyInput } from '@/ui/HotkeyInput';
import { confirmDialog, notify } from '@/ui/overlays';
import { buildPaletteList, isHexColor, paletteOf } from '@/views/notes/noteTheme';
import { NoteFontSettings } from '@/views/notes/NoteFontSettings';

import { AiSettingsGroups } from './AiSettings';
import { MailCodesRows } from './MailCodesSettings';
import { McpSettingsGroup } from './McpSettings';
import { MemoryPerformancePanel } from './MemoryPerformancePanel';
import { ORB_COLORS, WaterOrb } from '@/views/clipboard-panel/WaterOrb';
import '@/views/clipboard-panel/orb.css';
import { FrameStyleRows } from './FrameStyleRows';
import { HotkeyStudioPanel } from './HotkeyStudioPanel';
import { ToolbarOrder } from './ToolbarOrder';
import { Group, Row, SettingsSectionContext } from './settingsParts';
import { StorageCleanRows } from './StorageClean';
import { TranslateSettingsGroups } from './TranslateSettings';
import { UpdateBanner, UpdateDialog, useUpdate } from './UpdateDialog';

/** 验证码保留时间的预设（秒）；0 = 不删 */
const OTP_EXPIRE_PRESETS = ['30', '60', '300', '0'];

const SECTIONS = ['general', 'permissions', 'capture', 'longshot', 'record', 'ocr', 'translate', 'selection', 'ai', 'mcp', 'network', 'clipboard', 'notes', 'inputStats', 'island', 'screenRecord', 'hotkeys', 'appearance', 'storage', 'performance', 'update', 'developer', 'about'] as const;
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

export function SettingsPage({
  section,
  onReplayNotesOnboarding,
}: {
  section: string | null;
  onReplayNotesOnboarding?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const settings = useSettings();
  const update = useSettingsStore((s) => s.update);
  const scroller = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();
  const info = useQuery({ queryKey: ['app-info'], queryFn: system.appInfo });
  const hotkeys = useQuery({ queryKey: ['hotkeys'], queryFn: system.hotkeys });
  const { status: upd, prompt } = useUpdate();
  const [updOpen, setUpdOpen] = useState(false);
  // 验证码保留时间选了"自定义"（数值还没改成预设以外的值时也要显示输入框）
  const [otpCustom, setOtpCustom] = useState(false);
  // macOS 的屏幕录制 / 辅助功能权限；别的平台两项都是 null，不显示这一组。
  // 用户去系统设置里改完回来时窗口重新获得焦点，顺带重查一次
  const perms = useQuery({ queryKey: ['permissions'], queryFn: system.permissions, refetchOnWindowFocus: true });
  const mediaAccess = useQuery({
    queryKey: ['media-access'],
    queryFn: async () => ({ microphone: await record.mediaAccess('microphone'), camera: await record.mediaAccess('camera') }),
    refetchOnWindowFocus: true,
  });
  const permRows = (['screenCapture', 'accessibility'] as (keyof Permissions)[]).filter((k) => perms.data?.[k] != null);

  // 左边栏选中的分类；别处（剪贴板面板的"剪贴板设置…"、托盘）可以指定打开哪一类
  const [current, setCurrent] = useState<Section>(isSection(section) ? section : 'general');
  const prevSectionRef = useRef<Section>(current);
  useEffect(() => {
    if (isSection(section)) setCurrent(section);
  }, [section]);
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 });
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

  // 搜索：有字时右边显示所有分类，只留标题 / 说明里有这些字的行（分组标题、分类名对上了整组都留）
  const [query, setQuery] = useState('');
  const [hitSections, setHitSections] = useState<Set<string> | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searching = query.trim() !== '';
  // 设置一变，条件显示的行可能多出来 / 少掉，跟着重新过滤
  useLayoutEffect(() => {
    const found = filterSettings(listRef.current, query);
    setHitSections((prev) => (sameSet(prev, found) ? prev : found));
  }, [query, settings, permRows.length]);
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
  /** 换数据位置：选文件夹 → 确认 → 应用重启，启动时把数据搬过去 */
  const changeDataDir = async (toDefault: boolean) => {
    const dir = toDefault ? null : await system.pickDirectory().catch(() => null);
    if (!toDefault && !dir) return;
    const shown = toDefault ? (info.data?.defaultDataDir ?? '') : `${dir!.replace(/[\\/]+$/, '')}${isMac ? '/' : '\\'}ClipFlow`;
    const ok = await confirmDialog({
      title: t('settings.storage.moveTitle', { path: /[\\/]ClipFlow$/.test(dir ?? '') ? dir : shown }),
      body: t('settings.storage.moveBody'),
      confirmLabel: t('settings.storage.moveConfirm'),
    });
    if (!ok) return;
    system.changeDataDir(dir).catch(notify.error);
  };
  const setHotkey = (action: HotkeyAction, accel: string) => {
    update((d) => {
      d.hotkeys[action] = accel;
    })
      .then(() => window.setTimeout(() => void qc.invalidateQueries({ queryKey: ['hotkeys'] }), 300))
      .catch(notify.error);
  };
  const hk = (action: HotkeyAction) => hotkeys.data?.find((h) => h.action === action);
  const rec = settings.record;
  // 打开麦克风 / 摄像头：先问系统要权限（第一次会弹框），被拒了就不打开，提示去系统设置里开
  const toggleMedia = async (kind: MediaKind, on: boolean) => {
    if (on) {
      const access = await record.mediaRequest(kind).catch(() => 'denied' as const);
      void qc.invalidateQueries({ queryKey: ['media-access'] });
      if (access !== 'granted') {
        notify.error(t('settings.record.denied', { name: t(`settings.record.${kind}`) }));
        return;
      }
    }
    set((d) => void (d.record[kind] = on));
  };
  const mediaDesc = (kind: MediaKind) => {
    const access = mediaAccess.data?.[kind];
    return access === 'denied' ? t('settings.record.deniedDesc') : t(`settings.record.${kind}Desc`);
  };
  const visuals = currentVisuals();
  const c = settings.capture;
  const cb = settings.clipboard;
  const smartModels = settings.ai.providers
    .filter((p) => p.enabled)
    .flatMap((p) => p.models.map((m) => ({ value: `${p.id}/${m}`, label: `${p.name} · ${m}` })));
  const otpExpireMode = otpCustom || !OTP_EXPIRE_PRESETS.includes(String(cb.otpExpireSecs)) ? 'custom' : String(cb.otpExpireSecs);

  return (
    <section className="page settings-page">
      {/* 左：分类列表（彩色图标）；右：只显示选中的那一类 */}
      <aside className="settings-side">
        <h1 className="settings-side__title">{t('nav.settings')}</h1>
        <SearchField
          ref={searchRef}
          className="settings-side__search"
          value={query}
          placeholder={t('settings.search.placeholder')}
          onChange={setQuery}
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
              <p>{hitSections?.size ? t('settings.search.desc', { query: query.trim() }) : t('settings.search.empty', { query: query.trim() })}</p>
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
            {upd && <UpdateBanner status={upd} onOpen={() => setUpdOpen(true)} />}
          </Collapsible>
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

          {permRows.length > 0 && (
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

          <Group id="capture" title={t('settings.section.capture')}>
            <Row title={t('settings.capture.finishAction')}>
              <Select
                value={c.finishAction}
                options={[
                  { value: 'copy', label: t('settings.capture.finishCopy') },
                  { value: 'copyAndSave', label: t('settings.capture.finishCopySave') },
                ]}
                onChange={(v) => set((d) => void (d.capture.finishAction = v))}
              />
            </Row>
            <Row title={t('settings.capture.saveToLibrary')} desc={t('settings.capture.saveToLibraryDesc')}>
              <Switch checked={c.saveToLibrary} onChange={(v) => set((d) => void (d.capture.saveToLibrary = v))} />
            </Row>
            <Row title={t('settings.capture.saveDir')} desc={<span className="cn-selectable">{info.data?.saveDir}</span>}>
              <Button
                size="sm"
                onClick={() =>
                  void system.pickDirectory().then((dir) => {
                    if (dir) {
                      set((d) => void (d.capture.saveDirectory = dir));
                      void qc.invalidateQueries({ queryKey: ['app-info'] });
                    }
                  })
                }
              >
                {t('common.change')}
              </Button>
              <Button size="sm" variant="ghost" icon={FolderOpen} onClick={() => void system.openFolder('save')}>
                {t('common.open')}
              </Button>
            </Row>
            <Row title={t('settings.capture.fileName')} desc={t('settings.capture.fileNameDesc')}>
              <TextField
                defaultValue={c.fileNameTemplate}
                style={{ width: 240 }}
                onBlur={(e) => e.target.value.trim() && set((d) => void (d.capture.fileNameTemplate = e.target.value.trim()))}
              />
            </Row>
            <Row title={t('settings.capture.format')}>
              <Segmented
                value={c.imageFormat}
                options={[
                  { value: 'png', label: 'PNG' },
                  { value: 'jpg', label: 'JPG' },
                ]}
                onChange={(v) => set((d) => void (d.capture.imageFormat = v))}
              />
            </Row>
            {c.imageFormat === 'jpg' && (
              <Row title={t('settings.capture.jpgQuality')}>
                <span className="set-row__value cn-numeric">{c.jpgQuality}</span>
                <Slider value={c.jpgQuality} min={60} max={100} onChange={(v) => set((d) => void (d.capture.jpgQuality = v))} />
              </Row>
            )}
            <Row title={t('settings.capture.maskOpacity')} desc={t('settings.capture.maskOpacityDesc')}>
              <span className="set-row__value cn-numeric">{c.maskOpacity > 0 ? `${Math.round(c.maskOpacity * 100)}%` : t('settings.capture.noDim')}</span>
              <Slider value={Math.round(c.maskOpacity * 100)} min={0} max={80} onChange={(v) => set((d) => void (d.capture.maskOpacity = v / 100))} />
            </Row>
            <Row title={t('settings.capture.instantAction')} desc={t('settings.capture.instantActionDesc', { hotkey: accelLabel(settings.hotkeys.instant) })}>
              <Select
                value={c.instantAction}
                options={[
                  { value: 'select', label: t('settings.capture.instantSelect') },
                  { value: 'copy', label: t('settings.capture.instantCopy') },
                  { value: 'save', label: t('settings.capture.instantSave') },
                ]}
                onChange={(v) => set((d) => void (d.capture.instantAction = v))}
              />
            </Row>
            <Row title={t('settings.capture.instantCursor')} desc={t('settings.capture.instantCursorDesc')}>
              <Switch checked={c.instantCursor} onChange={(v) => set((d) => void (d.capture.instantCursor = v))} />
            </Row>
            <div className="set-row set-row--stack">
              <div className="set-row__label">
                <div className="set-row__title">{t('settings.capture.toolbarOrder')}</div>
                <div className="set-row__desc">{t('settings.capture.toolbarOrderDesc')}</div>
              </div>
              <ToolbarOrder value={c} onChange={(v) => set((d) => void Object.assign(d.capture, v))} />
            </div>
            <Row title={t('settings.capture.toolbarStyle')} desc={t('settings.capture.toolbarStyleDesc')}>
              <Segmented
                value={c.toolbarStyle === 'frosted' || c.toolbarStyle === 'glass' ? c.toolbarStyle : 'flat'}
                options={[
                  { value: 'glass', label: t('settings.capture.toolbarStyleOpt.glass') },
                  { value: 'frosted', label: t('settings.capture.toolbarStyleOpt.frosted') },
                  { value: 'flat', label: t('settings.capture.toolbarStyleOpt.flat') },
                ]}
                onChange={(v) => set((d) => void (d.capture.toolbarStyle = v))}
              />
            </Row>
            <FrameStyleRows
              name={t('settings.frame.captureName')}
              value={c.frame}
              onChange={(v) => set((d) => void (d.capture.frame = v))}
              record={{ value: c.recordHandles ?? 'halfBar', onChange: (v) => set((d) => void (d.capture.recordHandles = v)) }}
            />
            <Row title={t('settings.capture.magnifier')}>
              <Switch checked={c.showMagnifier} onChange={(v) => set((d) => void (d.capture.showMagnifier = v))} />
            </Row>
            <Row title={t('settings.capture.colorFormat')} desc={t('settings.capture.colorFormatDesc')}>
              <Segmented
                value={c.colorFormat}
                options={[
                  { value: 'hex', label: 'HEX' },
                  { value: 'rgb', label: 'RGB' },
                  { value: 'hsl', label: 'HSL' },
                ]}
                onChange={(v) => set((d) => void (d.capture.colorFormat = v))}
              />
            </Row>
            <Row title={t('settings.capture.detectLevel')} desc={t('settings.capture.detectLevelDesc')}>
              <Segmented
                // 以前还有一档"区块"（只框大块）：和"元素"用的是同一批框、只是丢掉小的，剩下的常是看不见的包装层，
                // 反而框错；元素档本来就能滚轮切外层 / 内层，所以去掉了
                value={!c.detectWindows ? 'off' : !c.detectChildWindows ? 'window' : 'element'}
                options={(['off', 'window', 'element'] as const).map((v) => ({ value: v, label: t(`settings.capture.detectLevelOpt.${v}`) }))}
                onChange={(v) =>
                  set((d) => {
                    d.capture.detectWindows = v !== 'off';
                    d.capture.detectChildWindows = v === 'element';
                    d.capture.elementLevel = 'element';
                  })
                }
              />
            </Row>
            <Row title={t('settings.capture.autoScanCodes')} desc={t('settings.capture.autoScanCodesDesc')}>
              <Switch checked={c.autoScanCodes} onChange={(v) => set((d) => void (d.capture.autoScanCodes = v))} />
            </Row>
            <Row title={t('settings.capture.inplaceOriginal')} desc={t('settings.capture.inplaceOriginalDesc')}>
              <Segmented
                value={c.inplaceOriginal}
                options={(['side', 'toggle'] as const).map((v) => ({ value: v, label: t(`settings.capture.inplaceOriginalOpt.${v}`) }))}
                onChange={(v) => set((d) => void (d.capture.inplaceOriginal = v))}
              />
            </Row>
            <Row title={t('settings.capture.snap')} desc={t('settings.capture.snapDesc')}>
              <span className="set-row__value cn-numeric">{c.snapThreshold}px</span>
              <Slider value={c.snapThreshold} min={0} max={24} onChange={(v) => set((d) => void (d.capture.snapThreshold = v))} />
            </Row>
            <Row title={t('settings.capture.rightClick')}>
              <Select
                value={c.rightClick}
                options={[
                  { value: 'none', label: t('settings.capture.rightClickNone') },
                  { value: 'exit', label: t('settings.capture.rightClickExit') },
                  { value: 'cancelSelection', label: t('settings.capture.rightClickCancel') },
                ]}
                onChange={(v) => set((d) => void (d.capture.rightClick = v))}
              />
            </Row>
          </Group>

          <Group id="record" title={t('settings.section.record')}>
            <Row title={t('settings.record.gifResolution')} desc={t('settings.record.gifResolutionDesc')}>
              <Segmented
                value={rec.gifResolution}
                options={[
                  { value: 'original', label: t('settings.record.original') },
                  { value: '1080p', label: '1080p' },
                  { value: '720p', label: '720p' },
                  { value: '480p', label: '480p' },
                ]}
                onChange={(v) => set((d) => void (d.record.gifResolution = v))}
              />
            </Row>
            <Row title={t('settings.capture.gifFps')} desc={t('settings.capture.gifFpsDesc')}>
              <Segmented
                value={String(c.gifFps)}
                options={['5', '10', '15', '20', '30'].map((v) => ({ value: v, label: `${v} fps` }))}
                onChange={(v) => set((d) => void (d.capture.gifFps = Number(v)))}
              />
            </Row>
            <Row title={t('settings.record.gifLoop')} desc={t('settings.record.gifLoopDesc')}>
              <Switch checked={rec.gifLoop} onChange={(v) => set((d) => void (d.record.gifLoop = v))} />
            </Row>
            <Row title={t('settings.record.cursor')}>
              <Switch checked={c.gifCursor} onChange={(v) => set((d) => void (d.capture.gifCursor = v))} />
            </Row>
            <Row title={t('settings.record.editBeforeSave')} desc={t('settings.record.editBeforeSaveDesc')}>
              <Switch checked={rec.editBeforeSave} onChange={(v) => set((d) => void (d.record.editBeforeSave = v))} />
            </Row>
          </Group>
          <Group id="record-video" title={t('settings.record.videoTitle')} note={t('settings.record.videoNote')}>
            <Row title={t('settings.record.resolution')} desc={t('settings.record.resolutionDesc')}>
              <Segmented
                value={rec.resolution}
                options={[
                  { value: 'original', label: t('settings.record.original') },
                  { value: '1080p', label: '1080p' },
                  { value: '720p', label: '720p' },
                ]}
                onChange={(v) => set((d) => void (d.record.resolution = v))}
              />
            </Row>
            <Row title={t('settings.record.fps')}>
              <Segmented
                value={String(rec.fps)}
                options={['15', '24', '30', '60'].map((v) => ({ value: v, label: `${v} fps` }))}
                onChange={(v) => set((d) => void (d.record.fps = Number(v) as Settings['record']['fps']))}
              />
            </Row>
            <Row title={t('settings.record.quality')} desc={t('settings.record.qualityDesc')}>
              <span className="set-row__value cn-numeric">{rec.quality}</span>
              <Slider value={rec.quality} min={10} max={100} step={5} onChange={(v) => set((d) => void (d.record.quality = v))} />
            </Row>
            <Row title={t('settings.record.codec')} desc={t('settings.record.codecDesc')}>
              <Segmented
                value={rec.codec}
                options={[
                  { value: 'h264', label: 'H.264' },
                  { value: 'hevc', label: 'H.265' },
                ]}
                onChange={(v) => set((d) => void (d.record.codec = v))}
              />
            </Row>
            <Row title={t('settings.record.maxSeconds')}>
              <Select
                value={String(rec.maxSeconds)}
                options={[60, 180, 300, 600, 1800, 3600].map((v) => ({ value: String(v), label: t('settings.record.minutes', { count: v / 60 }) }))}
                onChange={(v) => set((d) => void (d.record.maxSeconds = Number(v)))}
              />
            </Row>
            <Row title={t('settings.record.systemAudio')} desc={t('settings.record.systemAudioDesc')}>
              <Switch checked={rec.systemAudio} onChange={(v) => set((d) => void (d.record.systemAudio = v))} />
            </Row>
            <Row title={t('settings.record.microphone')} desc={mediaDesc('microphone')}>
              <Switch checked={rec.microphone} onChange={(v) => void toggleMedia('microphone', v)} />
            </Row>
            {rec.systemAudio && rec.microphone && (
              <Row title={t('settings.record.separateTracks')} desc={t('settings.record.separateTracksDesc')}>
                <Switch checked={rec.separateAudioTracks} onChange={(v) => set((d) => void (d.record.separateAudioTracks = v))} />
              </Row>
            )}
            <Row title={t('settings.record.camera')} desc={mediaDesc('camera')}>
              <Switch checked={rec.camera} onChange={(v) => void toggleMedia('camera', v)} />
            </Row>
            {rec.camera && (
              <>
                <Row title={t('record.fx.cameraShape')} desc={t('settings.record.cameraPlace')}>
                  <Segmented
                    value={rec.cameraShape}
                    options={(['circle', 'square', 'rounded'] as const).map((v) => ({ value: v, label: t(`record.fx.shape.${v}`) }))}
                    onChange={(v) => set((d) => void (d.record.cameraShape = v))}
                  />
                </Row>
                <Row title={t('settings.record.cameraSize')}>
                  <span className="set-row__value cn-numeric">{rec.cameraPx}px</span>
                  <Slider value={rec.cameraPx} min={60} max={480} step={10} onChange={(v) => set((d) => void (d.record.cameraPx = v))} />
                </Row>
              </>
            )}
          </Group>

          <Group id="longshot" title={t('settings.section.longshot')} note={t('settings.longshot.note')}>
            <Row title={t('settings.longshot.debounce')} desc={t('settings.longshot.debounceDesc')}>
              <span className="set-row__value cn-numeric">{settings.longshot.scrollDebounceMs}ms</span>
              <Slider
                value={settings.longshot.scrollDebounceMs}
                min={100}
                max={400}
                step={20}
                onChange={(v) => set((d) => void (d.longshot.scrollDebounceMs = v))}
              />
            </Row>
            <Row title={t('settings.longshot.maxHeight')}>
              <Select
                value={String(settings.longshot.maxHeight)}
                options={['8000', '16000', '32000'].map((v) => ({ value: v, label: `${Number(v).toLocaleString()} px` }))}
                onChange={(v) => set((d) => void (d.longshot.maxHeight = Number(v)))}
              />
            </Row>
          </Group>

          <Group
            id="ocr"
            title={t('settings.section.ocr')}
            note={
              settings.ocr.engine === 'siliconflow'
                ? t('settings.ocr.siliconflowNote')
                : info.data && !info.data.ocr.rapid
                  ? t('settings.ocr.rapidMissing')
                  : t('settings.ocr.note')
            }
          >
            <Row title={t('settings.ocr.engine')}>
              <Select
                value={settings.ocr.engine}
                options={[
                  { value: 'rapid', label: `RapidOCR${info.data?.ocr.rapid === false ? ` (${t('settings.ocr.unavailable')})` : ''}` },
                  ...(info.data?.ocr.paddle || settings.ocr.engine === 'paddle' ? [{ value: 'paddle' as const, label: 'PaddleOCR' }] : []),
                  {
                    value: 'siliconflow',
                    label: `${t('settings.ocr.siliconflow')}${info.data?.ocr.siliconflow === false ? ` (${t('settings.ocr.needKey')})` : ''}`,
                  },
                  { value: 'system', label: `${t('settings.ocr.system')}${info.data?.ocr.system === false ? ` (${t('settings.ocr.unavailable')})` : ''}` },
                ]}
                onChange={(v) => set((d) => void (d.ocr.engine = v))}
              />
            </Row>
            {settings.ocr.engine === 'siliconflow' && (
              <SiliconFlowOcrRows settings={settings} set={set} status={info.data?.ocr} />
            )}
            <Row title={t('settings.ocr.autoCopy')} desc={t('settings.ocr.autoCopyDesc')}>
              <Switch checked={settings.ocr.autoCopy} onChange={(v) => set((d) => void (d.ocr.autoCopy = v))} />
            </Row>
            <Row title={t('settings.ocr.instant')} desc={t('settings.ocr.instantDesc')}>
              <Switch checked={c.ocrInstant} onChange={(v) => set((d) => void (d.capture.ocrInstant = v))} />
            </Row>
            <Row title={t('settings.ocr.maskOpacity')} desc={t('settings.ocr.maskOpacityDesc')}>
              <span className="set-row__value cn-numeric">{c.ocrMaskOpacity > 0 ? `${Math.round(c.ocrMaskOpacity * 100)}%` : t('settings.capture.noDim')}</span>
              <Slider value={Math.round(c.ocrMaskOpacity * 100)} min={0} max={80} onChange={(v) => set((d) => void (d.capture.ocrMaskOpacity = v / 100))} />
            </Row>
            <FrameStyleRows name={t('settings.frame.ocrName')} value={c.ocrFrame} onChange={(v) => set((d) => void (d.capture.ocrFrame = v))} />
            <Row title={t('settings.ocr.idle')} desc={t('settings.ocr.idleDesc')}>
              <Select
                value={String(settings.ocr.idleTimeoutMinutes)}
                options={[
                  { value: '1', label: t('settings.ocr.minutes', { count: 1 }) },
                  { value: '5', label: t('settings.ocr.minutes', { count: 5 }) },
                  { value: '15', label: t('settings.ocr.minutes', { count: 15 }) },
                  { value: '0', label: t('settings.ocr.never') },
                ]}
                onChange={(v) => set((d) => void (d.ocr.idleTimeoutMinutes = Number(v)))}
              />
            </Row>
            <Row title={t('settings.ocr.keepBreaks')}>
              <Switch checked={settings.ocr.keepLineBreaks} onChange={(v) => set((d) => void (d.ocr.keepLineBreaks = v))} />
            </Row>
            {/* 可下载的 PaddleOCR 引擎只有 Windows 版 */}
            {!isMac && <PaddleEngineRow status={info.data?.ocr} />}
            <LatexModelRow status={info.data?.ocr} />
          </Group>

          <TranslateSettingsGroups settings={settings} set={set} />

          <AiSettingsGroups settings={settings} set={set} />

          <McpSettingsGroup settings={settings} set={set} />

          <Group id="clipboard" title={t('settings.section.clipboard')} note={t('settings.clipboard.privacyNote')}>
            <Row title={t('settings.clipboard.enabled')}>
              <Switch checked={cb.enabled} onChange={(v) => set((d) => void (d.clipboard.enabled = v))} />
            </Row>
            <Row title={t('settings.clipboard.panelStyle')}>
              <Segmented
                value={cb.panelStyle}
                options={[
                  { value: 'bottom', label: t('settings.clipboard.bottom') },
                  { value: 'yabbistir', label: t('settings.clipboard.yabbistir') },
                  { value: 'vertical', label: t('settings.clipboard.vertical') },
                ]}
                onChange={(v) => set((d) => void (d.clipboard.panelStyle = v))}
              />
            </Row>
            {cb.panelStyle === 'bottom' && (
              <Row title={t('settings.clipboard.docked')} desc={t('settings.clipboard.dockedDesc')}>
                <Switch checked={cb.panelDocked} onChange={(v) => set((d) => void (d.clipboard.panelDocked = v))} />
              </Row>
            )}
            {cb.panelStyle === 'bottom' && (
              <Row
                title={t(isMac ? 'settings.clipboard.overDock' : 'settings.clipboard.overTaskbar')}
                desc={t(isMac ? 'settings.clipboard.overDockDesc' : 'settings.clipboard.overTaskbarDesc')}
              >
                <Switch checked={cb.panelOverDock} onChange={(v) => set((d) => void (d.clipboard.panelOverDock = v))} />
              </Row>
            )}
            <Row title={t('settings.clipboard.animation')} desc={t('settings.clipboard.animationDesc')}>
              <Switch checked={cb.panelAnimation} onChange={(v) => set((d) => void (d.clipboard.panelAnimation = v))} />
            </Row>
            <Row title={t('settings.clipboard.memoryMode')} desc={t('settings.clipboard.memoryModeDesc')}>
              <Select
                value={cb.panelMemoryMode ?? 'idle_5m'}
                options={[
                  { value: 'idle_5m', label: t('settings.clipboard.memoryModeOpt.idle5m') },
                  { value: 'release_on_close', label: t('settings.clipboard.memoryModeOpt.releaseOnClose') },
                  { value: 'keep_alive', label: t('settings.clipboard.memoryModeOpt.keepAlive') },
                ]}
                onChange={(v) => set((d) => void (d.clipboard.panelMemoryMode = v))}
              />
            </Row>
            {cb.panelStyle !== 'yabbistir' && (
              <Row title={t('settings.clipboard.peekSize')} desc={t('settings.clipboard.peekSizeDesc')}>
                <Segmented
                  value={cb.peekSize ?? 'medium'}
                  options={(['small', 'medium', 'large'] as const).map((v) => ({ value: v, label: t(`settings.clipboard.size.${v}`) }))}
                  onChange={(v) => set((d) => void (d.clipboard.peekSize = v))}
                />
              </Row>
            )}
            {cb.panelStyle === 'bottom' && (
              <Row title={t('settings.clipboard.scrollFeel')} desc={t('settings.clipboard.scrollFeelDesc')}>
                <Segmented
                  value={cb.scrollFeel ?? 'smooth'}
                  options={(['smooth', 'classic'] as const).map((v) => ({ value: v, label: t(`settings.clipboard.scroll.${v}`) }))}
                  onChange={(v) => set((d) => void (d.clipboard.scrollFeel = v))}
                />
              </Row>
            )}
            <Row title={t('settings.clipboard.blur')} desc={t('settings.clipboard.blurDesc')}>
              <Switch checked={cb.panelBlur} onChange={(v) => set((d) => void (d.clipboard.panelBlur = v))} />
            </Row>
            <Row title={t('settings.clipboard.orbColor')} desc={t('settings.clipboard.orbColorDesc')}>
              <div className="orb-picker" role="radiogroup">
                {ORB_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    role="radio"
                    aria-checked={(cb.orbColor || 'ocean') === c}
                    className="orb-picker__item"
                    title={t(`settings.clipboard.orb.${c}`)}
                    onClick={() => set((d) => void (d.clipboard.orbColor = c))}
                  >
                    <WaterOrb color={c} size={22} interactive />
                  </button>
                ))}
              </div>
            </Row>
            <Row title={t('settings.clipboard.smartAi')} desc={t('settings.clipboard.smartAiDesc')}>
              <Switch checked={cb.smartAi} onChange={(v) => set((d) => void (d.clipboard.smartAi = v))} />
            </Row>
            {cb.smartAi && (
              <Row title={t('settings.clipboard.smartModel')} desc={t('settings.clipboard.smartModelDesc')}>
                <Select
                  value={smartModels.some((m) => m.value === cb.smartModel) ? cb.smartModel : ''}
                  width={220}
                  options={[{ value: '', label: t('settings.clipboard.smartModelDefault') }, ...smartModels]}
                  onChange={(v) => set((d) => void (d.clipboard.smartModel = v))}
                />
              </Row>
            )}
            {isMac && (
              <Row title={t('settings.clipboard.smsCodes')} desc={t('settings.clipboard.smsCodesDesc')}>
                <Switch checked={cb.smsCodes} onChange={(v) => set((d) => void (d.clipboard.smsCodes = v))} />
              </Row>
            )}
            {isMac && cb.smsCodes && perms.data?.fullDiskAccess === false && (
              <Row title={t('settings.permissions.fullDisk')} desc={t('settings.permissions.fullDiskDesc')}>
                <Button size="sm" onClick={() => void system.requestPermission('fullDiskAccess').catch(notify.error)}>
                  {t('settings.permissions.grant')}
                </Button>
              </Row>
            )}
            <MailCodesRows settings={settings} set={set} />
            <Row title={t('settings.clipboard.otpMask')} desc={t('settings.clipboard.otpMaskDesc')}>
              <Switch checked={cb.otpMask} onChange={(v) => set((d) => void (d.clipboard.otpMask = v))} />
            </Row>
            <Row title={t('settings.clipboard.otpExpire')} desc={t('settings.clipboard.otpExpireDesc')}>
              <>
                {otpExpireMode === 'custom' && (
                  <>
                    <TextField
                      key={cb.otpExpireSecs}
                      type="number"
                      min={5}
                      max={86400}
                      defaultValue={cb.otpExpireSecs || 120}
                      style={{ width: 84 }}
                      onBlur={(e) => {
                        const secs = Math.round(Number(e.target.value));
                        if (secs >= 5 && secs <= 86400) set((d) => void (d.clipboard.otpExpireSecs = secs));
                      }}
                    />
                    <span className="set-row__value">{t('settings.clipboard.otpSeconds')}</span>
                  </>
                )}
                <Select
                  value={otpExpireMode}
                  width={120}
                  options={[...OTP_EXPIRE_PRESETS, 'custom'].map((v) => ({ value: v, label: t(`settings.clipboard.otpExpireOpt.${v}`) }))}
                  onChange={(v) => {
                    setOtpCustom(v === 'custom');
                    if (v !== 'custom') set((d) => void (d.clipboard.otpExpireSecs = Number(v)));
                  }}
                />
              </>
            </Row>
            <Row title={t('settings.clipboard.respectPrivacy')} desc={t('settings.clipboard.respectPrivacyDesc')}>
              <Switch checked={cb.respectPrivacyFlag} onChange={(v) => set((d) => void (d.clipboard.respectPrivacyFlag = v))} />
            </Row>
            <Row title={t('settings.clipboard.blacklist')} desc={t('settings.clipboard.blacklistDesc')}>
              <Switch checked={cb.useBlacklist} onChange={(v) => set((d) => void (d.clipboard.useBlacklist = v))} />
            </Row>
            {cb.useBlacklist && (
              <Row title={t('settings.clipboard.blacklistApps')}>
                <TextField
                  defaultValue={cb.blacklist.join(', ')}
                  placeholder="keepass.exe, 1password.exe"
                  style={{ width: 280 }}
                  onBlur={(e) =>
                    set((d) => {
                      d.clipboard.blacklist = e.target.value
                        .split(/[,，\s]+/)
                        .map((s) => s.trim())
                        .filter(Boolean);
                    })
                  }
                />
              </Row>
            )}
            <Row title={t('settings.clipboard.retention')} desc={t('settings.clipboard.retentionDesc')}>
              <Select
                value={String(cb.retentionDays)}
                options={['0', '30', '90', '180', '365'].map((v) => ({ value: v, label: v === '0' ? t('settings.clipboard.forever') : t('settings.clipboard.days', { count: Number(v) }) }))}
                onChange={(v) => set((d) => void (d.clipboard.retentionDays = Number(v)))}
              />
            </Row>
            <Row title={t('settings.clipboard.maxItems')}>
              <Select
                value={String(cb.retentionMaxItems)}
                options={['0', '10000', '50000'].map((v) => ({ value: v, label: v === '0' ? t('settings.clipboard.unlimited') : Number(v).toLocaleString() }))}
                onChange={(v) => set((d) => void (d.clipboard.retentionMaxItems = Number(v)))}
              />
            </Row>
            <Row title={t('settings.clipboard.limits')}>
              <Select
                value={String(cb.maxTextMb)}
                width={96}
                options={['1', '5', '20'].map((v) => ({ value: v, label: t('settings.clipboard.textMb', { mb: v }) }))}
                onChange={(v) => set((d) => void (d.clipboard.maxTextMb = Number(v)))}
              />
              <Select
                value={String(cb.maxImageMb)}
                width={96}
                options={['10', '30', '100'].map((v) => ({ value: v, label: t('settings.clipboard.imageMb', { mb: v }) }))}
                onChange={(v) => set((d) => void (d.clipboard.maxImageMb = Number(v)))}
              />
            </Row>
            <Row title={t('settings.clipboard.clear')} desc={t('settings.clipboard.clearDesc')}>
              <Button
                size="sm"
                variant="danger"
                onClick={() =>
                  void confirmDialog({ title: t('clip.clearTitle'), body: t('clip.clearBody'), confirmLabel: t('clip.clear'), danger: true }).then((ok) => {
                    if (!ok) return;
                    clipboard
                      .clear('unpinned')
                      .then((n) => notify.success(t('clip.cleared', { count: n })))
                      .catch(notify.error);
                  })
                }
              >
                {t('clip.clear')}
              </Button>
            </Row>
          </Group>

          <Group id="notes" title={t('settings.section.notes')} note={t('settings.notes.note')}>
            <Row title={t('settings.notes.enabled')} desc={t('settings.notes.enabledDesc')}>
              <Switch
                checked={settings.notes.enabled}
                onChange={(v) => set((d) => void (d.notes.enabled = v))}
                label={t('settings.notes.enabled')}
              />
            </Row>
            <Row title={t('settings.notes.managerLayout')} desc={t('settings.notes.managerLayoutDesc')}>
              <Segmented
                value={(settings.notes.managerLayout ?? 'shelf') as NoteManagerLayout}
                options={[
                  { value: 'shelf' as NoteManagerLayout, label: t('settings.notes.layoutShelf') },
                  { value: 'classic' as NoteManagerLayout, label: t('settings.notes.layoutClassic') },
                ]}
                onChange={(v) => set((d) => void (d.notes.managerLayout = v))}
              />
            </Row>
            <Row title={t('settings.notes.onboarding')} desc={t('settings.notes.onboardingDesc')}>
              <Button
                variant="secondary"
                onClick={() => onReplayNotesOnboarding?.()}
              >
                <Sparkles size={13} strokeWidth={1.85} />
                {t('settings.notes.replayOnboarding')}
              </Button>
            </Row>
            <Row title={t('settings.notes.dockStyle')} desc={t('settings.notes.dockStyleDesc')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                {(['dots', 'stack'] as NoteDockStyle[]).map((styleId) => {
                  const active = (settings.notes.dockStyle ?? 'dots') === styleId;
                  const edge = settings.notes.dockEdge ?? 'right';
                  const isLeft = edge === 'left';
                  const isBottom = edge === 'bottom';
                  return (
                    <button
                      key={styleId}
                      type="button"
                      aria-pressed={active}
                      onClick={() => set((d) => void (d.notes.dockStyle = styleId))}
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        gap: 5,
                        padding: 0,
                        background: 'transparent',
                        cursor: 'pointer',
                      }}
                    >
                      <span
                        style={{
                          position: 'relative',
                          width: 96,
                          height: 60,
                          borderRadius: 10,
                          border: active ? '2px solid var(--cn-accent)' : '1px solid var(--cn-separator)',
                          background: 'var(--cn-fill-quaternary)',
                          boxShadow: active ? '0 0 0 2px color-mix(in srgb, var(--cn-accent) 20%, transparent)' : 'none',
                          overflow: 'hidden',
                          display: 'block',
                          transition: 'border-color 150ms ease, box-shadow 150ms ease',
                        }}
                      >
                        {active && (
                          <span
                            style={{
                              position: 'absolute',
                              left: 5,
                              top: 5,
                              width: 14,
                              height: 14,
                              borderRadius: '50%',
                              background: 'var(--cn-accent)',
                              color: '#fff',
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                            }}
                          >
                            <Check size={9} strokeWidth={3} />
                          </span>
                        )}
                        {styleId === 'dots' ? (
                          <span
                            style={{
                              position: 'absolute',
                              ...(isBottom
                                ? { bottom: 0, left: '50%', transform: 'translateX(-50%)', flexDirection: 'row', padding: '2px 4px', borderRadius: '4px 4px 0 0' }
                                : isLeft
                                  ? { left: 0, top: '50%', transform: 'translateY(-50%)', flexDirection: 'column', padding: '4px 2px', borderRadius: '0 4px 4px 0' }
                                  : { right: 0, top: '50%', transform: 'translateY(-50%)', flexDirection: 'column', padding: '4px 2px', borderRadius: '4px 0 0 4px' }),
                              background: 'rgba(34, 36, 48, 0.56)',
                              display: 'inline-flex',
                              gap: 2,
                            }}
                          >
                            {['#f5e27a', '#a8e6cf', '#a8d1ff', '#f8b195'].map((c) => (
                              <span
                                key={c}
                                style={{
                                  width: isBottom ? 6 : 2.5,
                                  height: isBottom ? 2.5 : 6,
                                  borderRadius: 2,
                                  background: c,
                                }}
                              />
                            ))}
                          </span>
                        ) : (
                          <span
                            style={{
                              position: 'absolute',
                              ...(isBottom
                                ? { bottom: 0, left: '50%', transform: 'translateX(-50%)', width: 26, height: 11 }
                                : isLeft
                                  ? { left: 0, top: '50%', transform: 'translateY(-50%)', width: 11, height: 26 }
                                  : { right: 0, top: '50%', transform: 'translateY(-50%)', width: 11, height: 26 }),
                            }}
                          >
                            {['#f5e27a', '#a8d1ff', '#f8b195'].map((c, idx) => (
                              <span
                                key={c}
                                style={{
                                  position: 'absolute',
                                  ...(isBottom
                                    ? { bottom: 0, left: idx * 3, width: 18, height: 10 - idx * 1.2, borderRadius: '3px 3px 0 0' }
                                    : isLeft
                                      ? { left: 0, top: idx * 3, width: 10 - idx * 1.2, height: 18, borderRadius: '0 3px 3px 0' }
                                      : { right: 0, top: idx * 3, width: 10 - idx * 1.2, height: 18, borderRadius: '3px 0 0 3px' }),
                                  background: c,
                                  border: '0.5px solid rgba(0,0,0,0.14)',
                                  zIndex: 5 - idx,
                                }}
                              />
                            ))}
                          </span>
                        )}
                      </span>
                      <span
                        style={{
                          fontSize: 11.5,
                          fontWeight: active ? 600 : 400,
                          color: active ? 'var(--cn-accent)' : 'var(--cn-label-secondary)',
                        }}
                      >
                        {t(styleId === 'dots' ? 'settings.notes.dockStyleDots' : 'settings.notes.dockStyleStack')}
                      </span>
                    </button>
                  );
                })}
              </div>
            </Row>
            <Row title={t('settings.notes.dockEdge')} desc={t('settings.notes.dockEdgeDesc')}>
              <Segmented
                value={settings.notes.dockEdge ?? 'right'}
                options={[
                  { value: 'left' as NoteDockEdge, label: t('settings.notes.edgeLeft') },
                  { value: 'bottom' as NoteDockEdge, label: t('settings.notes.edgeBottom') },
                  { value: 'right' as NoteDockEdge, label: t('settings.notes.edgeRight') },
                ]}
                onChange={(v) => set((d) => void (d.notes.dockEdge = v))}
              />
            </Row>
            <NoteFontSettings settings={settings} set={set} />
            <Row title={t('settings.notes.defaultColor')} desc={t('settings.notes.defaultColorDesc')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                {buildPaletteList(settings.notes.customPalette).map((cid: NoteColor) => {
                  const selected = settings.notes.defaultColor === cid;
                  const p = paletteOf(cid);
                  const label = isHexColor(cid) ? cid : t(`notes.colors.${cid as NotePresetColor}`);
                  return (
                    <button
                      key={cid}
                      type="button"
                      title={label}
                      aria-label={label}
                      onClick={() => set((d) => void (d.notes.defaultColor = cid))}
                      style={{
                        width: 20,
                        height: 20,
                        borderRadius: '50%',
                        backgroundColor: p.bg,
                        border: selected ? '1.5px solid var(--cn-bg)' : '1px solid rgba(0,0,0,0.16)',
                        boxShadow: selected ? '0 0 0 1.6px var(--cn-label)' : 'none',
                        transform: selected ? 'scale(1.08)' : 'scale(1)',
                        transition: 'transform 150ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 150ms ease',
                      }}
                    />
                  );
                })}
              </div>
            </Row>
            <Row title={t('settings.notes.customPalette')} desc={t('settings.notes.customPaletteDesc')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {(settings.notes.customPalette ?? []).map((hex) => (
                  <span
                    key={hex}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      padding: '2px 6px 2px 4px',
                      borderRadius: 999,
                      background: 'var(--cn-fill-tertiary)',
                      fontSize: 11,
                    }}
                  >
                    <span
                      style={{
                        width: 12,
                        height: 12,
                        borderRadius: '50%',
                        backgroundColor: hex,
                        border: '1px solid rgba(0,0,0,0.18)',
                      }}
                    />
                    <span className="cn-mono">{hex}</span>
                    <button
                      type="button"
                      aria-label={t('common.delete')}
                      onClick={() =>
                        set((d) => {
                          d.notes.customPalette = (d.notes.customPalette ?? []).filter((c) => c !== hex);
                          if (d.notes.defaultColor === hex) d.notes.defaultColor = 'green';
                        })
                      }
                      style={{ display: 'inline-flex', opacity: 0.65, cursor: 'pointer' }}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
                {(settings.notes.customPalette?.length ?? 0) < 6 && (
                  <label
                    title={t('notes.pickCustomColor')}
                    style={{
                      position: 'relative',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      padding: '3px 8px',
                      borderRadius: 7,
                      border: '1px dashed var(--cn-separator)',
                      fontSize: 12,
                      cursor: 'pointer',
                    }}
                  >
                    <Plus size={12} />
                    <span>{t('settings.notes.addColor')}</span>
                    <input
                      type="color"
                      defaultValue="#F8D7E8"
                      onChange={(e) => {
                        const hex = e.target.value.toUpperCase();
                        set((d) => {
                          const list = d.notes.customPalette ?? [];
                          if (!list.includes(hex) && list.length < 6) {
                            d.notes.customPalette = [...list, hex];
                          }
                        });
                      }}
                      style={{ position: 'absolute', inset: 0, opacity: 0, cursor: 'pointer', width: '100%' }}
                    />
                  </label>
                )}
              </div>
            </Row>
            <Row title={t('settings.notes.markdownPreview')} desc={t('settings.notes.markdownPreviewDesc')}>
              <Switch
                checked={settings.notes.markdownPreview ?? false}
                onChange={(v) => set((d) => void (d.notes.markdownPreview = v))}
                label={t('settings.notes.markdownPreview')}
              />
            </Row>
            <Row title={t('settings.notes.reminderSound')} desc={t('settings.notes.reminderSoundDesc')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={Volume2}
                  onClick={() => playNoteReminderChime()}
                >
                  {t('settings.notes.reminderSoundPreview')}
                </Button>
                <Switch
                  checked={settings.notes.reminderSound ?? true}
                  onChange={(v) => set((d) => void (d.notes.reminderSound = v))}
                  label={t('settings.notes.reminderSound')}
                />
              </div>
            </Row>
            <Row
              title={t('settings.notes.voiceAutoTranscribe')}
              desc={t('settings.notes.voiceAutoTranscribeDesc')}
            >
              <Switch
                checked={settings.notes.voiceAutoTranscribe ?? true}
                onChange={(v) => set((d) => void (d.notes.voiceAutoTranscribe = v))}
                label={t('settings.notes.voiceAutoTranscribe')}
              />
            </Row>
            <Row
              title={t('settings.notes.voiceAsrEndpoint')}
              desc={t('settings.notes.voiceAsrEndpointDesc')}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                <TextField
                  value={settings.notes.voiceAsrBaseUrl ?? ''}
                  onChange={(e) => {
                    const v = e.target.value;
                    set((d) => void (d.notes.voiceAsrBaseUrl = v));
                  }}
                  placeholder="https://api.siliconflow.cn/v1"
                  style={{ width: 210 }}
                />
                <TextField
                  value={settings.notes.voiceAsrModel ?? ''}
                  onChange={(e) => {
                    const v = e.target.value;
                    set((d) => void (d.notes.voiceAsrModel = v));
                  }}
                  placeholder="FunAudioLLM/SenseVoiceSmall"
                  style={{ width: 195 }}
                />
              </div>
            </Row>
            <Row title={t('settings.notes.cloudSync')} desc={t('settings.notes.cloudSyncDesc')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Button
                  size="sm"
                  icon={Cloud}
                  onClick={() =>
                    void notes
                      .syncNow()
                      .then((count) => notify.success(t('notes.syncSuccess', { count })))
                      .catch(notify.error)
                  }
                >
                  {t('notes.syncNow')}
                </Button>
                <Switch
                  checked={settings.notes.cloudSync ?? true}
                  onChange={(v) => set((d) => void (d.notes.cloudSync = v))}
                  label={t('settings.notes.cloudSync')}
                />
              </div>
            </Row>
            <Row
              title={t('settings.notes.notesFolder')}
              desc={
                settings.notes.notesFolder?.trim() ? (
                  <span className="cn-selectable">{settings.notes.notesFolder}</span>
                ) : (
                  t('settings.notes.notesFolderDesc')
                )
              }
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <Button
                  size="sm"
                  icon={FolderOpen}
                  onClick={() =>
                    void system.pickDirectory().then((dir) => {
                      if (dir) {
                        set((d) => void (d.notes.notesFolder = dir));
                      }
                    })
                  }
                >
                  {t('settings.notes.chooseFolder')}
                </Button>
                {settings.notes.notesFolder?.trim() && (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void notes.openFolder().catch(notify.error)}
                    >
                      {t('common.open')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={RefreshCw}
                      onClick={() =>
                        void notes
                          .syncFolderNow()
                          .then((count) => notify.success(t('notes.folderSyncSuccess', { count })))
                          .catch(notify.error)
                      }
                    >
                      {t('settings.notes.syncFolderNow')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => set((d) => void (d.notes.notesFolder = ''))}
                    >
                      {t('settings.translate.clear')}
                    </Button>
                  </>
                )}
              </div>
            </Row>
            {(['notesManager', 'notesNew', 'notesOpenLast', 'notesToggleDeck'] as HotkeyAction[]).map((a) => {
              const status = hk(a);
              return (
                <Row
                  key={a}
                  title={t(`settings.hotkeys.${a}`)}
                  desc={status && !status.ok ? <span className="set-row__error">{status.error}</span> : undefined}
                >
                  <HotkeyInput value={settings.hotkeys[a]} error={status ? !status.ok : false} onChange={(v) => setHotkey(a, v)} />
                </Row>
              );
            })}
            <Row
              title={t('settings.notes.editorShortcuts')}
              desc={t('settings.notes.editorShortcutsDesc', { mod: isMac ? '⌘' : 'Ctrl+' })}
            />
            <Row title={t('settings.notes.hideInFullscreen')} desc={t('settings.notes.hideInFullscreenDesc')}>
              <Switch
                checked={settings.notes.hideInFullscreen}
                onChange={(v) => set((d) => void (d.notes.hideInFullscreen = v))}
                label={t('settings.notes.hideInFullscreen')}
              />
            </Row>
            <Row title={t('settings.notes.excludeFromCapture')} desc={t('settings.notes.excludeFromCaptureDesc')}>
              <Switch
                checked={settings.notes.excludeFromCapture}
                onChange={(v) => set((d) => void (d.notes.excludeFromCapture = v))}
                label={t('settings.notes.excludeFromCapture')}
              />
            </Row>
            <Row title={t('settings.notes.openManager')}>
              <Button size="sm" icon={ExternalLink} onClick={() => void notes.openManager()}>
                {t('notes.allNotes')}
              </Button>
            </Row>
          </Group>

          <Group id="island" title={t('settings.section.island')} note={t('settings.island.note')}>
            <Row title={t('settings.island.openStudio')} desc={t('settings.island.openStudioDesc')}>
              <Button size="sm" icon={ExternalLink} onClick={() => void broadcast('navigate', 'island')}>
                {t('settings.island.openStudioBtn')}
              </Button>
            </Row>
            <Row title={t('settings.island.enabled')} desc={t('settings.island.enabledDesc')}>
              <Switch
                checked={settings.island?.enabled ?? true}
                onChange={(v) => set((d) => void (d.island.enabled = v))}
                label={t('settings.island.enabled')}
              />
            </Row>
            <Row title={t('settings.island.hideInFullscreen')} desc={t('settings.island.hideInFullscreenDesc')}>
              <Switch
                checked={settings.island?.hideInFullscreen ?? true}
                onChange={(v) => set((d) => void (d.island.hideInFullscreen = v))}
                label={t('settings.island.hideInFullscreen')}
              />
            </Row>
            <Row title={t('settings.island.mondayFirst')}>
              <Switch
                checked={settings.island?.mondayFirst ?? true}
                onChange={(v) => set((d) => void (d.island.mondayFirst = v))}
                label={t('settings.island.mondayFirst')}
              />
            </Row>
          </Group>

          <Group id="screenRecord" title={t('settings.section.screenRecord')} note={t('settings.screenRecord.note')}>
            <Row title={t('settings.screenRecord.openWindow')} desc={t('settings.screenRecord.openWindowDesc')}>
              <Button size="sm" icon={ExternalLink} onClick={() => void screenRecord.openWindow('overview').catch(notify.error)}>
                {t('settings.screenRecord.openWindowBtn')}
              </Button>
            </Row>
            <Row title={t('settings.screenRecord.enabled')} desc={t('settings.screenRecord.enabledDesc')}>
              <Switch
                checked={settings.screenRecord?.enabled ?? true}
                onChange={(v) => set((d) => void (d.screenRecord.enabled = v))}
                label={t('settings.screenRecord.enabled')}
              />
            </Row>
            <Row title={t('settings.screenRecord.captureEnabled')} desc={t('settings.screenRecord.captureEnabledDesc')}>
              <Switch
                checked={settings.screenRecord?.captureEnabled ?? false}
                onChange={(v) => set((d) => void (d.screenRecord.captureEnabled = v))}
                label={t('settings.screenRecord.captureEnabled')}
              />
            </Row>
            <Row
              title={i18n.language.startsWith('zh') ? '截图保存位置' : 'Screenshot Storage Folder'}
              desc={
                settings.screenRecord?.captureDir?.trim()
                  ? settings.screenRecord.captureDir
                  : i18n.language.startsWith('zh')
                    ? '默认保存于应用数据目录下的 screen_record 文件夹，可自定义到其他磁盘'
                    : 'Saved under data directory / screen_record by default; pick any writable folder'
              }
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <Button
                  onClick={async () => {
                    const picked = await system.pickDirectory();
                    if (!picked) return;
                    const migrate = await confirmDialog({
                      title: i18n.language.startsWith('zh') ? '是否同时迁移已有截图？' : 'Migrate existing screenshots?',
                      body: i18n.language.startsWith('zh')
                        ? `将把图片保存位置改为 ${picked}。选择「迁移」会同步搬运已有历史截图；选择「取消」则仅新截图写入新位置。`
                        : `Save location will change to ${picked}. Confirm to move existing screenshots too, or cancel to apply for new frames only.`,
                      confirmLabel: i18n.language.startsWith('zh') ? '迁移已有截图' : 'Move existing',
                    });
                    try {
                      const res = await screenRecord.setCaptureDir(picked, Boolean(migrate));
                      notify.success(
                        i18n.language.startsWith('zh')
                          ? migrate
                            ? `已切换图片位置并迁移 ${res.migratedCount} 帧`
                            : '已更新截图保存位置'
                          : 'Screenshot folder updated',
                      );
                    } catch (err) {
                      notify.error(err);
                    }
                  }}
                >
                  {i18n.language.startsWith('zh') ? '更改位置…' : 'Change…'}
                </Button>
                <Button onClick={() => void screenRecord.openFramesDir().catch(notify.error)}>
                  {i18n.language.startsWith('zh') ? '打开' : 'Open'}
                </Button>
                {settings.screenRecord?.captureDir?.trim() && (
                  <Button
                    onClick={async () => {
                      try {
                        await screenRecord.setCaptureDir(null, false);
                        notify.success(i18n.language.startsWith('zh') ? '已恢复默认保存位置' : 'Restored default folder');
                      } catch (err) {
                        notify.error(err);
                      }
                    }}
                  >
                    {i18n.language.startsWith('zh') ? '恢复默认' : 'Reset'}
                  </Button>
                )}
              </div>
            </Row>
            <Collapsible open={Boolean(settings.screenRecord?.captureEnabled)}>
              <Row title={t('settings.screenRecord.captureInterval')} desc={t('settings.screenRecord.captureIntervalDesc')}>
                <Select
                  value={String(settings.screenRecord?.captureIntervalSecs ?? 10)}
                  options={[
                    { value: '5', label: '5s' },
                    { value: '10', label: '10s' },
                    { value: '15', label: '15s' },
                    { value: '30', label: '30s' },
                    { value: '60', label: '60s' },
                  ]}
                  onChange={(v) => set((d) => void (d.screenRecord.captureIntervalSecs = Number(v)))}
                />
              </Row>
              <Row title={t('settings.screenRecord.targetKb')} desc={t('settings.screenRecord.targetKbDesc')}>
                <Select
                  value={String(settings.screenRecord?.targetKb ?? 120)}
                  options={[
                    { value: '80', label: '80 KB' },
                    { value: '120', label: '120 KB' },
                    { value: '180', label: '180 KB' },
                    { value: '300', label: '300 KB' },
                  ]}
                  onChange={(v) => set((d) => void (d.screenRecord.targetKb = Number(v)))}
                />
              </Row>
              <Row
                title={t('settings.screenRecord.storageQuota')}
                desc={
                  i18n.language.startsWith('zh')
                    ? `旧配额/保留期已统一由「屏幕时间 · 存储维护」预览与管理（当前自动维护：${settings.screenRecord?.autoMaintenance ? '已开启' : '未开启'}，过期清理：${(settings.screenRecord?.expireAfterDays ?? 0) > 0 ? `${settings.screenRecord.expireAfterDays} 天` : '永不过期'}，不会自动静默删图）`
                    : `Legacy quota/retention are now unified under Screen Time → Storage Maintenance (auto: ${settings.screenRecord?.autoMaintenance ? 'on' : 'off'}, expire: ${(settings.screenRecord?.expireAfterDays ?? 0) > 0 ? `${settings.screenRecord.expireAfterDays}d` : 'never'}; no silent auto-delete).`
                }
              >
                <Button
                  size="sm"
                  icon={ExternalLink}
                  onClick={() => void screenRecord.openWindow('storage').catch(notify.error)}
                >
                  {i18n.language.startsWith('zh') ? '前往存储维护' : 'Open Storage'}
                </Button>
              </Row>
            </Collapsible>
            <Row title={t('settings.screenRecord.skipPrivate')} desc={t('settings.screenRecord.skipPrivateDesc')}>
              <Switch
                checked={settings.screenRecord?.skipPrivateWindows ?? true}
                onChange={(v) => set((d) => void (d.screenRecord.skipPrivateWindows = v))}
                label={t('settings.screenRecord.skipPrivate')}
              />
            </Row>
            <Row title={t('settings.screenRecord.autoRedact')} desc={t('settings.screenRecord.autoRedactDesc')}>
              <Switch
                checked={settings.screenRecord?.autoRedactSensitive ?? true}
                onChange={(v) => set((d) => void (d.screenRecord.autoRedactSensitive = v))}
                label={t('settings.screenRecord.autoRedact')}
              />
            </Row>
            <Row title={t('settings.screenRecord.dailyFocusGoal')}>
              <Select
                value={String(settings.screenRecord?.dailyFocusGoalMins ?? 240)}
                options={[
                  { value: '120', label: '2h' },
                  { value: '180', label: '3h' },
                  { value: '240', label: '4h' },
                  { value: '300', label: '5h' },
                  { value: '360', label: '6h' },
                ]}
                onChange={(v) => set((d) => void (d.screenRecord.dailyFocusGoalMins = Number(v)))}
              />
            </Row>
            <Row title={t('settings.screenRecord.dailyDistractBudget')}>
              <Select
                value={String(settings.screenRecord?.dailyDistractBudgetMins ?? 45)}
                options={[
                  { value: '30', label: '30m' },
                  { value: '45', label: '45m' },
                  { value: '60', label: '1h' },
                  { value: '90', label: '1.5h' },
                ]}
                onChange={(v) => set((d) => void (d.screenRecord.dailyDistractBudgetMins = Number(v)))}
              />
            </Row>
            <Row title={t('settings.screenRecord.islandSync')} desc={t('settings.screenRecord.islandSyncDesc')}>
              <Switch
                checked={settings.screenRecord?.islandSync ?? true}
                onChange={(v) => set((d) => void (d.screenRecord.islandSync = v))}
                label={t('settings.screenRecord.islandSync')}
              />
            </Row>
            <Collapsible open={Boolean(settings.screenRecord?.islandSync ?? true)}>
              <Row title={t('settings.screenRecord.driftNudge')} desc={t('settings.screenRecord.driftNudgeDesc')}>
                <Select
                  value={String(settings.screenRecord?.driftNudgeMins ?? 10)}
                  options={[
                    { value: '0', label: i18n.language.startsWith('zh') ? '关闭' : 'Off' },
                    { value: '5', label: '5m' },
                    { value: '10', label: '10m' },
                    { value: '15', label: '15m' },
                    { value: '20', label: '20m' },
                  ]}
                  onChange={(v) => set((d) => void (d.screenRecord.driftNudgeMins = Number(v)))}
                />
              </Row>
            </Collapsible>
          </Group>

          <Group id="inputStats" title={t('settings.section.inputStats')} note={t('settings.inputStats.note')}>
            <InputHardwareSettingsPanel settings={settings} set={set} />
            <Row
              title={t('settings.inputStats.autoAdaptHardware')}
              desc={t('settings.inputStats.autoAdaptHardwareDesc')}
            >
              <Switch
                checked={settings.inputStats?.autoAdaptHardware ?? true}
                onChange={(v) => set((d) => void (d.inputStats.autoAdaptHardware = v))}
                label={t('settings.inputStats.autoAdaptHardware')}
              />
            </Row>
            <Row
              title={t('settings.inputStats.keyboardLayout')}
              desc={t('settings.inputStats.keyboardLayoutDesc')}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                <Segmented
                  value={(settings.inputStats?.keyboardLayout ?? 'tkl87') as KeyboardLayoutPreset}
                  options={[
                    { value: 'tkl87' as KeyboardLayoutPreset, label: t('settings.inputStats.layoutTkl87') },
                    { value: 'compact75' as KeyboardLayoutPreset, label: t('settings.inputStats.layoutCompact75') },
                    { value: 'compact65' as KeyboardLayoutPreset, label: t('settings.inputStats.layoutCompact65') },
                    { value: 'full104' as KeyboardLayoutPreset, label: t('settings.inputStats.layoutFull104') },
                  ]}
                  onChange={(v) => set((d) => void (d.inputStats.keyboardLayout = v))}
                />
                <div className="hw3d-swatches" role="radiogroup" aria-label={t('settings.inputStats.keyboardFinish')}>
                  {(['silver', 'obsidian', 'frost', 'cobalt'] as HardwareFinish[]).map((fin) => (
                    <button
                      key={fin}
                      type="button"
                      className={`hw3d-swatch hw3d-swatch--${fin}`}
                      data-selected={(settings.inputStats?.keyboardFinish ?? 'silver') === fin}
                      title={t(`settings.inputStats.finish.${fin}`)}
                      aria-label={t(`settings.inputStats.finish.${fin}`)}
                      onClick={() => set((d) => void (d.inputStats.keyboardFinish = fin))}
                    />
                  ))}
                </div>
              </div>
            </Row>
            <Row
              title={t('settings.inputStats.mouseShape')}
              desc={t('settings.inputStats.mouseShapeDesc')}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                <Segmented
                  value={(settings.inputStats?.mouseShape ?? 'symmetrical') as MouseShapePreset}
                  options={[
                    { value: 'symmetrical' as MouseShapePreset, label: t('settings.inputStats.shapeSymmetrical') },
                    { value: 'ergonomic' as MouseShapePreset, label: t('settings.inputStats.shapeErgonomic') },
                    { value: 'compact' as MouseShapePreset, label: t('settings.inputStats.shapeCompact') },
                  ]}
                  onChange={(v) => set((d) => void (d.inputStats.mouseShape = v))}
                />
                <div className="hw3d-swatches" role="radiogroup" aria-label={t('settings.inputStats.mouseFinish')}>
                  {(['obsidian', 'frost', 'silver', 'cobalt'] as HardwareFinish[]).map((fin) => (
                    <button
                      key={fin}
                      type="button"
                      className={`hw3d-swatch hw3d-swatch--${fin}`}
                      data-selected={(settings.inputStats?.mouseFinish ?? 'obsidian') === fin}
                      title={t(`settings.inputStats.finish.${fin}`)}
                      aria-label={t(`settings.inputStats.finish.${fin}`)}
                      onClick={() => set((d) => void (d.inputStats.mouseFinish = fin))}
                    />
                  ))}
                </div>
              </div>
            </Row>
            <Row title={t('settings.inputStats.enabled')} desc={t('settings.inputStats.enabledDesc')}>
              <Switch
                checked={settings.inputStats?.enabled ?? true}
                onChange={(v) => set((d) => void (d.inputStats.enabled = v))}
                label={t('settings.inputStats.enabled')}
              />
            </Row>
            <Row
              title={t('settings.inputStats.ignoreAutoRepeat')}
              desc={t('settings.inputStats.ignoreAutoRepeatDesc')}
            >
              <Switch
                checked={settings.inputStats?.ignoreAutoRepeat ?? true}
                onChange={(v) => set((d) => void (d.inputStats.ignoreAutoRepeat = v))}
                label={t('settings.inputStats.ignoreAutoRepeat')}
              />
            </Row>
            <Row title={t('settings.inputStats.mouseDpi')} desc={t('settings.inputStats.mouseDpiDesc')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                <Slider
                  min={400}
                  max={3200}
                  step={100}
                  value={Math.min(3200, Math.max(400, settings.inputStats?.mouseDpi ?? 800))}
                  onChange={(v) => set((d) => void (d.inputStats.mouseDpi = v))}
                  label={t('settings.inputStats.mouseDpi')}
                />
                <span className="set-row__value cn-numeric" style={{ minWidth: 64, textAlign: 'right' }}>
                  {settings.inputStats?.mouseDpi ?? 800} DPI
                </span>
                <Segmented
                  value={String(settings.inputStats?.mouseDpi ?? 800)}
                  options={['400', '800', '1600', '3200'].map((dpi) => ({
                    value: dpi,
                    label: dpi,
                  }))}
                  onChange={(v) => set((d) => void (d.inputStats.mouseDpi = Number(v)))}
                />
              </div>
            </Row>
            <Row title={t('settings.inputStats.dailyKeyGoal')} desc={t('settings.inputStats.dailyKeyGoalDesc')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Slider
                  min={1000}
                  max={30000}
                  step={1000}
                  value={Math.min(30000, Math.max(1000, settings.inputStats?.dailyKeyGoal ?? 8000))}
                  onChange={(v) => set((d) => void (d.inputStats.dailyKeyGoal = v))}
                  label={t('settings.inputStats.dailyKeyGoal')}
                />
                <span className="set-row__value cn-numeric" style={{ minWidth: 64, textAlign: 'right' }}>
                  {(settings.inputStats?.dailyKeyGoal ?? 8000).toLocaleString()}
                </span>
              </div>
            </Row>
            <Row title={t('settings.inputStats.excludedApps')} desc={t('settings.inputStats.excludedAppsDesc')}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                <TextField
                  key={(settings.inputStats?.excludedApps ?? []).join(',')}
                  defaultValue={(settings.inputStats?.excludedApps ?? []).join(', ')}
                  placeholder="1password.exe, bitwarden.exe, keepass.exe"
                  style={{ width: 280 }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter') {
                      e.currentTarget.blur();
                    }
                  }}
                  onBlur={(e) =>
                    set((d) => {
                      const unique = Array.from(
                        new Set(
                          e.target.value
                            .split(/[,，\s]+/)
                            .map((s) => s.trim().toLowerCase())
                            .filter(Boolean),
                        ),
                      );
                      d.inputStats.excludedApps = unique;
                    })
                  }
                />
                <Button
                  size="sm"
                  variant="ghost"
                  icon={RotateCcw}
                  onClick={() =>
                    set((d) => {
                      d.inputStats.excludedApps = [
                        '1password.exe',
                        'bitwarden.exe',
                        'keepass.exe',
                        'keepassxc.exe',
                        'enpass.exe',
                        'lastpass.exe',
                      ];
                    })
                  }
                >
                  {t('settings.inputStats.restoreDefaults')}
                </Button>
              </div>
            </Row>
            <Row title={t('settings.inputStats.retention')} desc={t('settings.inputStats.retentionDesc')}>
              <Select
                value={String(settings.inputStats?.retentionDays ?? 0)}
                width={140}
                options={['0', '30', '90', '180', '365'].map((v) => ({
                  value: v,
                  label:
                    v === '0'
                      ? t('settings.clipboard.forever')
                      : t('settings.clipboard.days', { count: Number(v) }),
                }))}
                onChange={(v) => set((d) => void (d.inputStats.retentionDays = Number(v)))}
              />
            </Row>
            <Row title={t('settings.inputStats.clearData')} desc={t('settings.inputStats.clearDataDesc')}>
              <Button
                size="sm"
                variant="danger"
                onClick={async () => {
                  const ok = await confirmDialog({
                    title: t('inputStats.clearConfirmTitle'),
                    body: t('inputStats.clearConfirmDesc'),
                    confirmLabel: t('inputStats.clearConfirmBtn'),
                    danger: true,
                  });
                  if (!ok) return;
                  try {
                    await inputStats.clear();
                    await qc.invalidateQueries({ queryKey: ['input-stats-report'] });
                    await qc.invalidateQueries({ queryKey: ['input-stats-today'] });
                    notify.success(t('inputStats.clearDone'));
                  } catch (err) {
                    notify.error(err);
                  }
                }}
              >
                {t('inputStats.clearConfirmBtn')}
              </Button>
            </Row>
          </Group>

          <Group id="hotkeys" title={t('settings.section.hotkeys')} note={t('settings.hotkeys.note')}>
            <HotkeyStudioPanel
              settings={settings}
              statuses={hotkeys.data ?? []}
              onChangeHotkey={setHotkey}
              onResetDefaults={() =>
                void system
                  .defaultHotkeys()
                  .then((defaults) =>
                    set(
                      (d) =>
                        void (d.hotkeys = {
                          ...d.hotkeys,
                          ...defaults,
                          ai: d.hotkeys.ai,
                          pinClipboard: d.hotkeys.pinClipboard,
                          inputTranslate: d.hotkeys.inputTranslate,
                        }),
                    ),
                  )
                  .catch(notify.error)
              }
            />
          </Group>

          <Group
            id="appearance"
            title={t('settings.section.appearance')}
            note={
              visuals?.micaSupported === false
                ? t('settings.appearance.micaUnsupported')
                : visuals && !visuals.transparencyEnabled
                  ? t('settings.appearance.transparencyOff')
                  : visuals?.powerSaver
                    ? t('settings.appearance.powerSaver')
                    : undefined
            }
          >
            <Row title={t('settings.appearance.theme')}>
              <Segmented
                value={settings.appearance.theme}
                options={[
                  { value: 'system', label: t('settings.appearance.system') },
                  { value: 'light', label: t('settings.appearance.light') },
                  { value: 'dark', label: t('settings.appearance.dark') },
                ]}
                onChange={(v) => set((d) => void (d.appearance.theme = v))}
              />
            </Row>
            <Row title={t('settings.appearance.glass')} desc={t('settings.appearance.glassDesc')}>
              <div style={visuals?.micaSupported === false ? { opacity: 0.45, pointerEvents: 'none' } : undefined}>
                <Segmented
                  value={settings.appearance.glassEffect}
                  options={[
                    { value: 'auto', label: t('settings.appearance.auto') },
                    { value: 'on', label: t('settings.appearance.on') },
                    { value: 'off', label: t('settings.appearance.off') },
                  ]}
                  onChange={(v) => set((d) => void (d.appearance.glassEffect = v))}
                />
              </div>
            </Row>
          </Group>

          <Group id="storage" title={t('settings.section.storage')}>
            <Row
              title={t('settings.storage.dataDir')}
              desc={
                <>
                  <span className="cn-selectable">{info.data?.dataDir}</span>
                  {info.data?.relocateError && <span className="set-row__error"> · {t('settings.storage.moveFailed', { reason: info.data.relocateError })}</span>}
                </>
              }
            >
              <Button size="sm" icon={FolderOpen} onClick={() => void system.openFolder('data')}>
                {t('common.open')}
              </Button>
              <Button size="sm" onClick={() => void changeDataDir(false)}>
                {t('settings.storage.move')}
              </Button>
              {info.data && info.data.dataDir !== info.data.defaultDataDir && (
                <Button size="sm" variant="ghost" onClick={() => void changeDataDir(true)}>
                  {t('settings.storage.moveBack')}
                </Button>
              )}
            </Row>
            <Row title={t('settings.storage.used')}>
              <span className="set-row__value">{info.data ? formatBytes(info.data.dataBytes) : '…'}</span>
            </Row>
            <StorageCleanRows settings={settings} set={set} />
            <Row title={t('settings.storage.logs')} desc={t('settings.storage.logsDesc')}>
              <Button size="sm" icon={FolderOpen} onClick={() => void system.openFolder('logs')}>
                {t('common.open')}
              </Button>
            </Row>
            <Row title={t('settings.storage.reset')} desc={t('settings.storage.resetDesc')}>
              <Button
                size="sm"
                onClick={() =>
                  void confirmDialog({ title: t('settings.storage.resetTitle'), confirmLabel: t('settings.storage.reset'), danger: true }).then((ok) => {
                    if (!ok) return;
                    system
                      .resetSettings()
                      .then((next) => useSettingsStore.setState({ settings: next }))
                      .catch(notify.error);
                  })
                }
              >
                {t('settings.storage.reset')}
              </Button>
            </Row>
          </Group>

          <MemoryPerformancePanel active={current === 'performance' && !searching} />

          <Group id="update" title={t('settings.section.update')}>
            <Row
              title={t('update.current', { version: upd?.current ?? info.data?.version ?? '' })}
              desc={
                upd?.error ? (
                  <span className="set-row__error">{upd.error}</span>
                ) : upd?.available ? (
                  t('update.found', { version: upd.available.version })
                ) : upd?.lastCheck ? (
                  t('update.latest', { time: relativeTime(upd.lastCheck) })
                ) : (
                  t('update.never')
                )
              }
            >
              {upd?.available && (
                <Button size="sm" variant="primary" onClick={() => setUpdOpen(true)}>
                  {t('update.view')}
                </Button>
              )}
              <Button
                size="sm"
                loading={upd?.checking}
                onClick={() =>
                  void updater
                    .check()
                    .then((s) => {
                      if (s.available) setUpdOpen(true);
                      else if (!s.error) notify.success(t('update.upToDate'));
                    })
                    .catch(notify.error)
                }
              >
                {t('update.check')}
              </Button>
            </Row>
            <Row title={t('update.auto')} desc={t('update.autoDesc')}>
              <Switch checked={settings.update.autoCheck} onChange={(v) => set((d) => void (d.update.autoCheck = v))} />
            </Row>
            <Row title={t('update.channel')} desc={t('update.channelDesc')}>
              <Select
                value={settings.update.channel}
                options={[
                  { value: 'cn', label: t('update.channelCn') },
                  { value: 'global', label: t('update.channelGlobal') },
                ]}
                onChange={(v) => set((d) => void (d.update.channel = v))}
              />
            </Row>
            <Row title={t('update.github')} desc={t('update.githubDesc')}>
              <Button size="sm" onClick={() => void system.openUrl('https://github.com/hoangmaituan882-hue/ClipFlow').catch(notify.error)}>
                <ExternalLink size={14} strokeWidth={1.75} />
                {t('update.githubOpen')}
              </Button>
            </Row>
          </Group>

          <DeveloperSettingsGroup />

          <Group id="about" title={t('settings.section.about')} note={t('settings.about.privacy')}>
            <div className="about">
              <span className="about__logo">
                <BrandMark size={38} />
              </span>
              <div>
                <div style={{ font: 'var(--cn-text-title-2)' }}>ClipFlow</div>
                <div className="set-row__desc">
                  {t('settings.about.version', { version: info.data?.version ?? '' })} · {t('settings.about.tagline')}
                </div>
              </div>
            </div>
            <Row title={t('settings.about.credits')} desc="Tauri · React · xcap · RapidOCR · SQLite · Lucide · Radix UI" />
            <Row title={t('settings.about.quit')}>
              <Button size="sm" onClick={() => void system.quit()}>
                {t('settings.about.quitButton')}
              </Button>
            </Row>
          </Group>
        </div>
        </SettingsSectionContext.Provider>
      </div>
      {upd && <UpdateDialog status={upd} open={updOpen} onClose={() => setUpdOpen(false)} />}
    </section>
  );
}

function DeveloperSettingsGroup() {
  const { t } = useTranslation();
  const { devPanelEnabled, playbackRate, setDevPanelEnabled, setPanelExpanded, setPlaybackRate, resetAll } = useMotionStore();
  return (
    <>
      <Group id="developer" title={t('settings.section.developer')} note={t('settings.developer.note')}>
        <Row title={t('settings.developer.floatingPanel')} desc={t('settings.developer.floatingPanelDesc')}>
          {devPanelEnabled && (
            <Button size="sm" variant="secondary" onClick={() => setPanelExpanded(true)}>
              {t('settings.developer.openFloating')}
            </Button>
          )}
          <Switch checked={devPanelEnabled} onChange={setDevPanelEnabled} />
        </Row>
        <Row title={t('settings.developer.playbackSpeed')} desc={t('settings.developer.playbackSpeedDesc')}>
          <Segmented
            value={String(playbackRate) as '1' | '0.25'}
            options={[
              { value: '1', label: '1×' },
              { value: '0.25', label: '0.25×' },
            ]}
            onChange={(v) => setPlaybackRate(v === '0.25' ? 0.25 : 1)}
          />
          <Button size="sm" variant="ghost" icon={RotateCcw} onClick={resetAll}>
            {t('settings.developer.resetAll')}
          </Button>
        </Row>
      </Group>
      <Group id="developer" title={t('settings.developer.liveTuningGroup')}>
        <MotionTuningPanel embedded />
      </Group>
    </>
  );
}

/** 硅基流动多语言 OCR & 视觉大模型预设（侧重中/英/日/韩/多语种与低延迟，不含公式强依赖） */
const SILICONFLOW_OCR_PRESETS = [
  { value: 'PaddlePaddle/PaddleOCR-VL-1.5', label: 'PaddleOCR-VL-1.5（0.9B · 109+ 多语言首选）', tag: '0.9B · 多语言' },
  { value: 'deepseek-ai/DeepSeek-OCR', label: 'DeepSeek-OCR（3B · 原位坐标框）', tag: '3B · 坐标框' },
  { value: 'Qwen/Qwen3-VL-8B-Instruct', label: 'Qwen3-VL-8B-Instruct（最新多语言极速）', tag: '8B · Qwen3' },
  { value: 'Qwen/Qwen3-VL-30B-A3B-Instruct', label: 'Qwen3-VL-30B-A3B-Instruct（MoE 均衡）', tag: '30B MoE' },
  { value: 'Qwen/Qwen3-VL-32B-Instruct', label: 'Qwen3-VL-32B-Instruct（旗舰多语言）', tag: '32B · 高精度' },
  { value: 'zai-org/GLM-4.6V', label: 'GLM-4.6V（智谱新一代多模态）', tag: 'GLM-4.6V' },
  { value: 'Qwen/Qwen2.5-VL-7B-Instruct', label: 'Qwen2.5-VL-7B-Instruct（经典轻量）', tag: '7B · 经典' },
  { value: 'PaddlePaddle/PaddleOCR-VL', label: 'PaddleOCR-VL（0.9B 经典版）', tag: '0.9B' },
] as const;

type SfProbeState =
  | { state: 'testing' }
  | { state: 'ok'; ms: number; preview: string }
  | { state: 'fail'; ms: number; error: string };

function sfLatencyTier(ms: number): 'fast' | 'mid' | 'slow' {
  if (ms < 1200) return 'fast';
  if (ms < 3000) return 'mid';
  return 'slow';
}

function formatSfLatency(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms} ms`;
}

function SiliconFlowOcrRows({
  settings,
  set,
  status,
}: {
  settings: Settings;
  set: (mutate: (d: Settings) => void) => void;
  status?: EngineStatus;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const secrets = useQuery({ queryKey: ['secrets'], queryFn: system.secrets });
  const [keyDraft, setKeyDraft] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [probes, setProbes] = useState<Record<string, SfProbeState>>({});
  const [benchingAll, setBenchingAll] = useState(false);

  const curModel = settings.ocr.siliconflowModel || 'deepseek-ai/DeepSeek-OCR';
  const isPreset = SILICONFLOW_OCR_PRESETS.some((p) => p.value === curModel);
  const [customMode, setCustomMode] = useState(!isPreset);
  const [customModelDraft, setCustomModelDraft] = useState(curModel);
  const [baseUrlDraft, setBaseUrlDraft] = useState(settings.ocr.siliconflowBaseUrl || 'https://api.siliconflow.cn/v1');

  useEffect(() => {
    setCustomModelDraft(curModel);
    if (!SILICONFLOW_OCR_PRESETS.some((p) => p.value === curModel)) {
      setCustomMode(true);
    }
  }, [curModel]);

  useEffect(() => {
    setBaseUrlDraft(settings.ocr.siliconflowBaseUrl || 'https://api.siliconflow.cn/v1');
  }, [settings.ocr.siliconflowBaseUrl]);

  const savedMask = secrets.data?.siliconflow ?? null;
  const hasKey = Boolean(savedMask || status?.siliconflow);
  const keyDesc = savedMask
    ? t('settings.ocr.siliconflowKeySaved', { mask: savedMask })
    : status?.siliconflowFromAi
      ? t('settings.ocr.siliconflowKeyFromAi')
      : t('settings.ocr.siliconflowKeyDesc');

  const activeTargetModel = (customMode ? customModelDraft.trim() : curModel) || curModel;
  const curProbe = probes[activeTargetModel];

  const probeOne = async (modelId: string) => {
    const trimmed = modelId.trim();
    if (!trimmed) return;
    setProbes((p) => ({ ...p, [trimmed]: { state: 'testing' } }));
    try {
      const res = await ocr.siliconflowProbe(trimmed, baseUrlDraft.trim() || undefined);
      if (res.ok) {
        setProbes((p) => ({
          ...p,
          [trimmed]: { state: 'ok', ms: res.latencyMs, preview: res.preview },
        }));
      } else {
        setProbes((p) => ({
          ...p,
          [trimmed]: {
            state: 'fail',
            ms: res.latencyMs,
            error: res.error ?? t('settings.translate.probeFail'),
          },
        }));
      }
    } catch (err) {
      setProbes((p) => ({
        ...p,
        [trimmed]: {
          state: 'fail',
          ms: 0,
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  };

  const benchPresets = async () => {
    if (benchingAll) return;
    if (!hasKey) {
      notify.info(t('settings.ocr.siliconflowNeedKeyFirst'));
      return;
    }
    const list = SILICONFLOW_OCR_PRESETS.map((p) => p.value);
    setBenchingAll(true);
    setProbes((prev) => {
      const next = { ...prev };
      for (const id of list) next[id] = { state: 'testing' };
      return next;
    });
    try {
      // 2 路并发，兼顾测速速度与硅基流动 RPM 限频安全
      const queue = [...list];
      const workers = Array.from({ length: 2 }, async () => {
        while (queue.length > 0) {
          const id = queue.shift();
          if (id) await probeOne(id);
        }
      });
      await Promise.all(workers);
    } finally {
      setBenchingAll(false);
    }
  };

  const testedPresetEntries = SILICONFLOW_OCR_PRESETS.filter((p) => probes[p.value]);
  const fastestSf = testedPresetEntries
    .flatMap((p) => {
      const st = probes[p.value];
      return st?.state === 'ok' ? [{ id: p.value as string, ms: st.ms }] : [];
    })
    .sort((a, b) => a.ms - b.ms)[0];

  const saveKey = async () => {
    const trimmed = keyDraft.trim();
    if (!trimmed) return;
    setSavingKey(true);
    try {
      await system.setSecret('siliconflow', trimmed);
      setKeyDraft('');
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['secrets'] }),
        qc.invalidateQueries({ queryKey: ['app-info'] }),
        qc.invalidateQueries({ queryKey: ['ocr-status'] }),
      ]);
      notify.success(t('settings.ocr.siliconflowKeyUpdated'));
    } catch (err) {
      notify.error(err);
    } finally {
      setSavingKey(false);
    }
  };

  const clearKey = async () => {
    setSavingKey(true);
    try {
      await system.setSecret('siliconflow', null);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['secrets'] }),
        qc.invalidateQueries({ queryKey: ['app-info'] }),
        qc.invalidateQueries({ queryKey: ['ocr-status'] }),
      ]);
      notify.success(t('settings.ocr.siliconflowKeyCleared'));
    } catch (err) {
      notify.error(err);
    } finally {
      setSavingKey(false);
    }
  };

  return (
    <>
      <Row title={t('settings.ocr.siliconflowModel')} desc={t('settings.ocr.siliconflowModelDesc')}>
        <Select
          value={customMode ? '__custom__' : curModel}
          options={[
            ...SILICONFLOW_OCR_PRESETS.map((p) => ({ value: p.value, label: p.label })),
            { value: '__custom__', label: t('settings.ocr.siliconflowCustomModel') },
          ]}
          onChange={(v) => {
            if (v === '__custom__') {
              setCustomMode(true);
            } else {
              setCustomMode(false);
              set((d) => void (d.ocr.siliconflowModel = v));
            }
          }}
        />
      </Row>
      {customMode && (
        <Row title={t('settings.ocr.siliconflowCustomModelId')} desc={t('settings.ocr.siliconflowCustomModelIdDesc')}>
          <TextField
            value={customModelDraft}
            placeholder="deepseek-ai/DeepSeek-OCR"
            style={{ width: 260 }}
            onChange={(e) => setCustomModelDraft(e.target.value)}
            onBlur={() => {
              const v = customModelDraft.trim();
              if (v && v !== settings.ocr.siliconflowModel) {
                set((d) => void (d.ocr.siliconflowModel = v));
              }
            }}
          />
        </Row>
      )}
      <Row title={t('settings.ocr.siliconflowKey')} desc={keyDesc}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <TextField
            type="password"
            value={keyDraft}
            placeholder={savedMask ? t('settings.translate.changeKey') : 'sk-...'}
            style={{ width: 170 }}
            onChange={(e) => setKeyDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') void saveKey();
            }}
          />
          <Button size="sm" loading={savingKey} disabled={!keyDraft.trim()} onClick={() => void saveKey()}>
            {t('common.save')}
          </Button>
          {savedMask && (
            <Button size="sm" variant="ghost" disabled={savingKey} onClick={() => void clearKey()}>
              {t('settings.translate.clear')}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void system.openUrl('https://cloud.siliconflow.cn/account/ak').catch(notify.error)}
          >
            {t('settings.ocr.siliconflowGetKey')}
          </Button>
        </div>
      </Row>
      <Row title={t('settings.ocr.siliconflowBaseUrl')} desc={t('settings.ocr.siliconflowBaseUrlDesc')}>
        <TextField
          value={baseUrlDraft}
          placeholder="https://api.siliconflow.cn/v1"
          style={{ width: 260 }}
          onChange={(e) => setBaseUrlDraft(e.target.value)}
          onBlur={() => {
            const v = baseUrlDraft.trim() || 'https://api.siliconflow.cn/v1';
            setBaseUrlDraft(v);
            if (v !== settings.ocr.siliconflowBaseUrl) {
              set((d) => void (d.ocr.siliconflowBaseUrl = v));
            }
          }}
        />
      </Row>
      <Row
        title={t('settings.ocr.siliconflowLatency')}
        desc={
          curProbe?.state === 'ok'
            ? t('settings.ocr.siliconflowLatencyOk', {
                model: activeTargetModel.split('/').pop() ?? activeTargetModel,
                ms: formatSfLatency(curProbe.ms),
                preview: curProbe.preview || 'OK',
              })
            : curProbe?.state === 'fail'
              ? curProbe.error
              : fastestSf
                ? t('settings.ocr.siliconflowFastest', {
                    model: fastestSf.id.split('/').pop() ?? fastestSf.id,
                    ms: formatSfLatency(fastestSf.ms),
                  })
                : t('settings.ocr.siliconflowLatencyDesc')
        }
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {curProbe && curProbe.state !== 'testing' && (
            curProbe.state === 'ok' ? (
              <span
                className="latency-pill cn-numeric"
                data-tier={sfLatencyTier(curProbe.ms)}
                title={curProbe.preview ? `OCR: ${curProbe.preview}` : undefined}
              >
                <i className="latency-pill__dot" />
                {formatSfLatency(curProbe.ms)}
              </span>
            ) : (
              <span className="latency-pill" data-tier="fail" title={curProbe.error}>
                <i className="latency-pill__dot" />
                {t('settings.translate.probeFail')}
              </span>
            )
          )}
          <Button
            size="sm"
            variant="ghost"
            icon={Gauge}
            loading={curProbe?.state === 'testing'}
            disabled={!hasKey || benchingAll}
            onClick={() => void probeOne(activeTargetModel)}
          >
            {t('settings.ocr.siliconflowProbeOne')}
          </Button>
          <Button
            size="sm"
            icon={ListChecks}
            loading={benchingAll}
            disabled={!hasKey}
            onClick={() => void benchPresets()}
          >
            {benchingAll ? t('settings.ocr.siliconflowBenching') : t('settings.ocr.siliconflowBenchAll')}
          </Button>
        </div>
      </Row>
      <Collapsible open={testedPresetEntries.length > 0}>
        <div className="sf-bench">
          {SILICONFLOW_OCR_PRESETS.map((preset) => {
            const st = probes[preset.value];
            if (!st) return null;
            const selected = !customMode && curModel === preset.value;
            const isFastest = fastestSf?.id === preset.value;
            return (
              <div key={preset.value} className="sf-bench__row" data-selected={selected || undefined}>
                <div className="sf-bench__info">
                  <span className="sf-bench__name">{preset.value.split('/').pop()}</span>
                  <span className="sf-bench__tag">{preset.tag}</span>
                  {isFastest && (
                    <span className="sf-bench__best">{t('settings.ocr.siliconflowFastestBadge')}</span>
                  )}
                </div>
                <div className="sf-bench__right">
                  {st.state === 'testing' ? (
                    <span className="sf-bench__pending">{t('settings.ocr.siliconflowTesting')}</span>
                  ) : st.state === 'ok' ? (
                    <span
                      className="latency-pill cn-numeric"
                      data-tier={sfLatencyTier(st.ms)}
                      title={st.preview ? `OCR: ${st.preview}` : undefined}
                    >
                      <i className="latency-pill__dot" />
                      {formatSfLatency(st.ms)}
                    </span>
                  ) : (
                    <span className="latency-pill" data-tier="fail" title={st.error}>
                      <i className="latency-pill__dot" />
                      {t('settings.translate.probeFail')}
                    </span>
                  )}
                  <Button
                    size="sm"
                    variant={selected ? 'secondary' : 'ghost'}
                    disabled={selected || st.state === 'testing'}
                    onClick={() => {
                      setCustomMode(false);
                      set((d) => void (d.ocr.siliconflowModel = preset.value));
                    }}
                  >
                    {selected ? t('settings.ocr.siliconflowCurrent') : t('settings.ocr.siliconflowUseModel')}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </Collapsible>
    </>
  );
}

function PaddleEngineRow({ status }: { status?: EngineStatus }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [dl, setDl] = useState<PaddleDownload | null>(null);
  useEvent('ocr-engine-download', (p) => {
    setDl(p);
    if (!p.stage) void qc.invalidateQueries({ queryKey: ['app-info'] });
  });
  const cur = dl ?? status?.paddleDownload;
  const busy = !!cur?.stage;
  let desc = t('settings.ocr.paddleDesc');
  if (status && !status.avx) desc = t('settings.ocr.paddleNoAvx');
  else if (cur?.stage === 'downloading') desc = t('settings.ocr.paddleDownloading', { percent: Math.round((cur.progress ?? 0) * 100) });
  else if (cur?.stage === 'extracting') desc = t('settings.ocr.paddleExtracting');
  else if (cur?.error) desc = t('settings.ocr.paddleFailed', { error: cur.error });
  else if (status?.paddle) desc = t('settings.ocr.paddleInstalled');
  return (
    <Row title={t('settings.ocr.paddle')} desc={desc}>
      {status?.paddle && !busy ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            void ocr
              .paddleRemove()
              .then(() => qc.invalidateQueries({ queryKey: ['app-info'] }))
              .catch(notify.error)
          }
        >
          {t('settings.ocr.remove')}
        </Button>
      ) : (
        <Button size="sm" loading={busy} disabled={!status?.avx || busy} onClick={() => void ocr.paddleInstall().catch(() => undefined)}>
          {t('settings.ocr.download')}
        </Button>
      )}
    </Row>
  );
}

/** 本地公式识别模型：下载（带进度）/ 已安装可删除 / 这台电脑用不了 */
function LatexModelRow({ status }: { status?: EngineStatus }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [dl, setDl] = useState<PaddleDownload | null>(null);
  useEvent('ocr-latex-download', (p) => {
    setDl(p);
    if (!p.stage) void qc.invalidateQueries({ queryKey: ['app-info'] });
  });
  const cur = dl ?? status?.latexDownload;
  const busy = !!cur?.stage;
  const size = Math.round((status?.latexSize ?? 0) / 1_000_000);
  let desc = t('settings.ocr.latexDesc', { size });
  if (status && !status.latexSupported) desc = t('settings.ocr.latexUnsupported');
  else if (cur?.stage === 'downloading') desc = t('settings.ocr.paddleDownloading', { percent: Math.round((cur.progress ?? 0) * 100) });
  else if (cur?.stage === 'extracting') desc = t('settings.ocr.paddleExtracting');
  else if (cur?.error) desc = t('settings.ocr.paddleFailed', { error: cur.error });
  else if (status?.latex) desc = t('settings.ocr.latexInstalled');
  return (
    <Row title={t('settings.ocr.latex')} desc={desc}>
      {status?.latex && !busy ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            void ocr
              .latexRemove()
              .then(() => qc.invalidateQueries({ queryKey: ['app-info'] }))
              .catch(notify.error)
          }
        >
          {t('settings.ocr.remove')}
        </Button>
      ) : (
        <Button size="sm" loading={busy} disabled={!status?.latexSupported || busy} onClick={() => void ocr.latexInstall().catch(() => undefined)}>
          {t('settings.ocr.download')}
        </Button>
      )}
    </Row>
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
