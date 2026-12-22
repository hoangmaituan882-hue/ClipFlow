// 主窗口「灵动岛」可视化工作台：
// 顶部实时桌面预览舞台（同步反映贴边/悬浮外形、纯黑/液态玻璃材质、尺寸比例与多状态交互），
// 下方可视化定制外观、小组件开关与自定义排序、实时活动胶囊及瑞士天气三档卡片与城市管理。
// 设置页仅保留极少低频开关（总开关、全屏自动隐藏、周一起始），日常调校全部在这里所见即所得完成。

import './island-studio.css';
import '@/views/island/living-icons.css';

import { motion } from 'framer-motion';
import {
  Activity,
  Bell,
  Bluetooth,
  CalendarCheck2,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  ClipboardCopy,
  ClipboardList,
  Clock3,
  CloudRain,
  CloudSun,
  Hourglass,
  Keyboard,
  LayoutGrid,
  MemoryStick,
  Music2,
  Pause,
  Ruler,
  Search,
  Settings as SettingsIcon,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Sparkles,
  Timer,
  Volume2,
  VolumeX,
  Wifi,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { broadcast } from '@/lib/events';
import { island } from '@/lib/ipc';
import { isMac } from '@/lib/platform';
import { useSettings, useSettingsStore } from '@/lib/settings';
import type {
  IslandCollapsedMode,
  IslandSizeMode,
  IslandStyle,
  IslandTickerSlotId,
  IslandTickerTimersPriority,
  Settings,
  WeatherCardSize,
  WeatherSnapshot,
  WeatherUnit,
} from '@/lib/types';
import { ZhHeading } from '@/lib/typography';
import { Segmented, Switch } from '@/ui/controls';
import { formatClock, ISLAND_WIDGETS, type IslandWidgetId } from '@/views/island/islandData';
import {
  ALL_TICKER_SLOTS,
  DEFAULT_TICKER_ITEMS,
  normalizeTickerItems,
  type NotchTickerSlot,
} from '@/views/island/islandTickerModel';
import { toolbarClock, toolbarDate } from '@/views/island/toolbarLayout';
import { WeatherGlyph } from '@/views/island/WeatherGlyph';
import { formatTemp, formatTempFigure, weatherConditionLabel, weatherHeroTheme } from '@/views/island/weatherUtils';

import { consumeIslandDeveloperTab, IslandDeveloperPane } from './IslandDeveloperPane';
import { consumeIslandNotificationsTab, IslandNotificationsPane } from './IslandNotificationsPane';
import { IslandWeatherCitiesControl } from './IslandWeatherSettings';

type PreviewScene = 'ticker' | 'compact' | 'lyric' | 'weather' | 'focus' | 'media' | 'alert';

const TICKER_SLOT_META: Record<IslandTickerSlotId, { icon: typeof Timer; bg: string }> = {
  timers: { icon: Timer, bg: '#7c84ff' },
  clock: { icon: Clock3, bg: '#64748b' },
  weather: { icon: CloudSun, bg: '#0a84ff' },
  screentime: { icon: Hourglass, bg: '#14d4c8' },
  media: { icon: Music2, bg: '#ff375f' },
  calendar: { icon: CalendarCheck2, bg: '#30d158' },
  system: { icon: Activity, bg: '#38bdf8' },
  year: { icon: CalendarDays, bg: '#af52de' },
  input: { icon: Keyboard, bg: '#ff375f' },
};

const WIDGET_META: Record<
  IslandWidgetId,
  { icon: typeof CalendarCheck2; bg: string; descKey: string }
> = {
  calendar: { icon: CalendarCheck2, bg: '#30d158', descKey: 'islandStudio.wCalendarDesc' },
  weather: { icon: CloudSun, bg: '#0a84ff', descKey: 'islandStudio.wWeatherDesc' },
  controls: { icon: SlidersHorizontal, bg: '#6366f1', descKey: 'islandStudio.wControlsDesc' },
  screentime: { icon: Hourglass, bg: '#5e5ce6', descKey: 'islandStudio.wScreentimeDesc' },
  bento: { icon: LayoutGrid, bg: '#5856d6', descKey: 'islandStudio.wBentoDesc' },
  shelf: { icon: ClipboardList, bg: '#ff9500', descKey: 'islandStudio.wShelfDesc' },
  focus: { icon: Timer, bg: '#ff9f0a', descKey: 'islandStudio.wFocusDesc' },
  system: { icon: Activity, bg: '#38bdf8', descKey: 'islandStudio.wSystemDesc' },
  year: { icon: CalendarDays, bg: '#af52de', descKey: 'islandStudio.wYearDesc' },
  input: { icon: Keyboard, bg: '#ff375f', descKey: 'islandStudio.wInputDesc' },
};

function isWidgetId(v: string): v is IslandWidgetId {
  return (ISLAND_WIDGETS as string[]).includes(v);
}

export function IslandStudioPage() {
  const { t, i18n } = useTranslation();
  const settings = useSettings();
  const update = useSettingsStore((s) => s.update);
  const [previewScene, setScene] = useState<PreviewScene | null>(null);
  const [studioTab, setStudioTab] = useState<'studio' | 'notifications' | 'developer'>(() =>
    consumeIslandDeveloperTab()
      ? 'developer'
      : consumeIslandNotificationsTab()
        ? 'notifications'
        : 'studio',
  );
  const [weatherSnap, setWeatherSnap] = useState<WeatherSnapshot | null>(null);

  useEffect(() => {
    const onOpenNotif = () => {
      consumeIslandNotificationsTab();
      setStudioTab('notifications');
    };
    const onOpenDev = () => {
      consumeIslandDeveloperTab();
      setStudioTab('developer');
    };
    window.addEventListener('clipflow:island-studio-notifications', onOpenNotif);
    window.addEventListener('clipflow:island-studio-developer', onOpenDev);
    return () => {
      window.removeEventListener('clipflow:island-studio-notifications', onOpenNotif);
      window.removeEventListener('clipflow:island-studio-developer', onOpenDev);
    };
  }, []);

  const set = (mutate: (draft: Settings) => void) => {
    void update(mutate).catch(() => undefined);
  };

  const cfg = settings?.island;
  const enabled = cfg?.enabled ?? true;
  const developerMode = Boolean(cfg?.developerMode);
  const livingIcons = Boolean(cfg?.livingIcons);
  const toolbar = !isMac && !!cfg?.toolbarEnabled;

  useEffect(() => {
    if (!developerMode && studioTab === 'developer') {
      setStudioTab('studio');
    }
  }, [developerMode, studioTab]);
  const collapsedMode: IslandCollapsedMode = cfg?.collapsedMode === 'classic' ? 'classic' : 'ticker';
  const tickerItems = useMemo(() => normalizeTickerItems(cfg?.tickerItems), [cfg?.tickerItems]);
  const tickerIntervalSec =
    typeof cfg?.tickerIntervalSec === 'number' && Number.isFinite(cfg.tickerIntervalSec)
      ? Math.max(0, Math.min(60, Math.round(cfg.tickerIntervalSec)))
      : 5;
  const tickerTimersPriority: IslandTickerTimersPriority =
    cfg?.tickerTimersPriority === 'mix' ? 'mix' : 'timers_only';
  const scene = previewScene ?? (toolbar ? 'compact' : collapsedMode === 'ticker' ? 'ticker' : 'weather');
  const [pvTickerIdx, setPvTickerIdx] = useState(0);
  const style: IslandStyle = cfg?.style === 'floating' ? 'floating' : 'attached';
  const sizeMode: IslandSizeMode = (cfg?.sizeMode ?? 'auto') as IslandSizeMode;
  const glass = cfg?.glass ?? false;
  const lyricPill = cfg?.lyricPill ?? true;
  const showMedia = cfg?.showMedia ?? true;
  const showHud = cfg?.showHud ?? true;
  const hideSystemVolumeOsd = cfg?.hideSystemVolumeOsd ?? true;
  const showCopy = cfg?.showCopy ?? true;
  const replaceToasts = cfg?.replaceToasts ?? true;
  const weatherCompact = cfg?.weatherCompact ?? true;
  const weatherRainAlerts = cfg?.weatherRainAlerts ?? true;
  const weatherWarnings = cfg?.weatherWarnings ?? true;
  const weatherUnit: WeatherUnit = cfg?.weatherUnit === 'f' ? 'f' : 'c';
  const weatherCardSize: WeatherCardSize =
    cfg?.weatherCardSize === 'medium' || cfg?.weatherCardSize === 'tall' ? cfg.weatherCardSize : 'compact';

  const enabledWidgets = useMemo<IslandWidgetId[]>(() => {
    const raw = (cfg?.widgets ?? ISLAND_WIDGETS).filter(isWidgetId);
    const dedup: IslandWidgetId[] = [];
    for (const id of raw) {
      if (!dedup.includes(id)) dedup.push(id);
    }
    return dedup.length > 0 ? dedup : ['calendar'];
  }, [cfg?.widgets]);

  const orderedCards = useMemo<IslandWidgetId[]>(() => {
    const rest = ISLAND_WIDGETS.filter((w) => !enabledWidgets.includes(w));
    return [...enabledWidgets, ...rest];
  }, [enabledWidgets]);

  const isCustomOrder = useMemo(() => {
    const expected = ISLAND_WIDGETS.filter((w) => enabledWidgets.includes(w));
    return expected.some((w, i) => enabledWidgets[i] !== w);
  }, [enabledWidgets]);

  // 静默拉一次本地缓存天气用于舞台实时预览（有缓存时零网络请求）
  const cityDep = `${cfg?.weatherSelected ?? -1}:${cfg?.weatherCities?.length ?? 0}`;
  useEffect(() => {
    let cancelled = false;
    void island
      .weatherGet(false)
      .then((snap) => {
        if (!cancelled) setWeatherSnap(snap);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [cityDep]);

  const toggleWidget = (id: IslandWidgetId, nextOn: boolean) => {
    set((d) => {
      const cur = (d.island.widgets ?? ISLAND_WIDGETS).filter(isWidgetId);
      if (nextOn) {
        if (!cur.includes(id)) cur.push(id);
      } else {
        if (cur.length <= 1) return;
        const idx = cur.indexOf(id);
        if (idx >= 0) cur.splice(idx, 1);
      }
      d.island.widgets = cur;
    });
  };

  const moveWidget = (id: IslandWidgetId, delta: -1 | 1) => {
    set((d) => {
      const cur = (d.island.widgets ?? ISLAND_WIDGETS).filter(isWidgetId);
      const idx = cur.indexOf(id);
      const target = idx + delta;
      if (idx < 0 || target < 0 || target >= cur.length) return;
      const tmp = cur[idx]!;
      cur[idx] = cur[target]!;
      cur[target] = tmp;
      d.island.widgets = cur;
    });
  };

  const resetWidgetOrder = () => {
    set((d) => {
      const cur = new Set((d.island.widgets ?? ISLAND_WIDGETS).filter(isWidgetId));
      d.island.widgets = ISLAND_WIDGETS.filter((w) => cur.has(w));
    });
  };

  const orderedTickerSlots = useMemo<IslandTickerSlotId[]>(() => {
    const rest = ALL_TICKER_SLOTS.filter((id) => !tickerItems.includes(id));
    return [...tickerItems, ...rest];
  }, [tickerItems]);

  const toggleTickerSlot = (id: IslandTickerSlotId, nextOn: boolean) => {
    set((d) => {
      const cur = normalizeTickerItems(d.island.tickerItems);
      if (nextOn) {
        if (!cur.includes(id)) cur.push(id);
      } else {
        if (cur.length <= 1) return;
        const idx = cur.indexOf(id);
        if (idx >= 0) cur.splice(idx, 1);
      }
      d.island.tickerItems = cur;
    });
  };

  const moveTickerSlot = (id: IslandTickerSlotId, delta: -1 | 1) => {
    set((d) => {
      const cur = normalizeTickerItems(d.island.tickerItems);
      const idx = cur.indexOf(id);
      const target = idx + delta;
      if (idx < 0 || target < 0 || target >= cur.length) return;
      const tmp = cur[idx]!;
      cur[idx] = cur[target]!;
      cur[target] = tmp;
      d.island.tickerItems = cur;
    });
  };

  const resetTickerOrder = () => {
    set((d) => {
      d.island.tickerItems = [...DEFAULT_TICKER_ITEMS];
    });
  };

  const pvTickerSlots = useMemo<NotchTickerSlot[]>(() => {
    const sampleTimers: NotchTickerSlot[] = [
      {
        key: 'pv-timer-deep',
        kind: 'timers',
        panelTarget: 'focus',
        peekKind: 'focus',
        title: 'Deep work',
        value: '24:53',
        progress: 0.72,
        color: '#7c84ff',
        iconKind: 'timer',
        needsSecondTick: false,
      },
      {
        key: 'pv-timer-sw',
        kind: 'timers',
        panelTarget: 'focus',
        peekKind: 'focus',
        title: t('island.stopwatchMode'),
        value: '00:54',
        progress: 0.88,
        color: '#4dc28a',
        iconKind: 'stopwatch',
        needsSecondTick: false,
      },
    ];
    if (tickerTimersPriority === 'timers_only' && tickerItems.includes('timers')) {
      return sampleTimers;
    }
    const list: NotchTickerSlot[] = [];
    for (const id of tickerItems) {
      if (id === 'timers') list.push(...sampleTimers);
      else if (id === 'clock') {
        list.push({
          key: 'pv-clock',
          kind: 'clock',
          panelTarget: 'calendar',
          peekKind: 'clock',
          title: toolbarDate(Date.now(), i18n.language || 'zh-CN'),
          value: formatClock(Date.now()),
          progress: 0.68,
          color: '#e5e5ea',
          iconKind: 'clock',
          needsSecondTick: false,
        });
      } else if (id === 'weather') {
        list.push({
          key: 'pv-weather',
          kind: 'weather',
          panelTarget: 'weather',
          peekKind: 'weather',
          title: `${weatherSnap?.displayName || '上海'} · ${weatherConditionLabel(weatherSnap?.weatherCode ?? 0, i18n.language || 'zh-CN')}`,
          value: formatTemp(weatherSnap?.temperature ?? 24, weatherUnit),
          progress: 0.65,
          color: '#fbbf24',
          iconKind: 'weather',
          weatherCode: weatherSnap?.weatherCode ?? 0,
          weatherIsDay: weatherSnap?.isDay ?? true,
          needsSecondTick: false,
        });
      } else if (id === 'screentime') {
        list.push({
          key: 'pv-screentime',
          kind: 'screentime',
          panelTarget: 'screentime',
          peekKind: 'screentime',
          title: t('island.screentime'),
          value: '3h 42m',
          progress: 0.76,
          color: '#14d4c8',
          iconKind: 'screentime',
          needsSecondTick: false,
        });
      } else if (id === 'media') {
        list.push({
          key: 'pv-media',
          kind: 'media',
          panelTarget: 'media',
          peekKind: 'media',
          title: 'Blinding Lights',
          value: '',
          progress: 0.52,
          color: '#ff4560',
          iconKind: 'media',
          mediaPlaying: true,
          needsSecondTick: false,
        });
      } else if (id === 'calendar') {
        list.push({
          key: 'pv-calendar',
          kind: 'calendar',
          panelTarget: 'calendar',
          peekKind: 'calendar',
          title: t('islandStudio.tickerSlot.calendar'),
          value: '18m',
          progress: 0.74,
          color: '#30d158',
          iconKind: 'calendar',
          needsSecondTick: false,
        });
      } else if (id === 'system') {
        list.push({
          key: 'pv-system',
          kind: 'system',
          panelTarget: 'system',
          peekKind: 'system',
          title: 'CPU 24%',
          value: 'CPU 24%',
          progress: 0.62,
          color: '#38bdf8',
          iconKind: 'system',
          needsSecondTick: false,
        });
      } else if (id === 'year') {
        list.push({
          key: 'pv-year',
          kind: 'year',
          panelTarget: 'year',
          peekKind: 'year',
          title: '2026 · W51',
          value: '97.1%',
          progress: 0.97,
          color: '#af52de',
          iconKind: 'year',
          needsSecondTick: false,
        });
      } else if (id === 'input') {
        list.push({
          key: 'pv-input',
          kind: 'input',
          panelTarget: 'input',
          peekKind: 'input',
          title: t('island.input'),
          value: '8.4k',
          progress: 0.84,
          color: '#ff375f',
          iconKind: 'input',
          needsSecondTick: false,
        });
      }
    }
    return list.length > 0 ? list : sampleTimers;
  }, [tickerItems, tickerTimersPriority, t, i18n.language, weatherSnap?.displayName, weatherSnap?.weatherCode, weatherSnap?.temperature, weatherSnap?.isDay, weatherUnit]);

  useEffect(() => {
    if (scene !== 'ticker' || pvTickerSlots.length <= 1) return;
    const ms = Math.max(2200, (tickerIntervalSec || 3) * 1000);
    const id = window.setInterval(() => {
      setPvTickerIdx((i) => (i + 1) % pvTickerSlots.length);
    }, Math.min(ms, 3400));
    return () => window.clearInterval(id);
  }, [scene, pvTickerSlots.length, tickerIntervalSec]);

  const lang = i18n.language || 'zh-CN';
  const pvHours = useMemo(() => {
    if (weatherSnap?.hours?.length) {
      return weatherSnap.hours.slice(0, 5).map((h) => ({
        hh: h.time.slice(11, 13) || '--',
        temp: h.temperature ?? 20,
      }));
    }
    return [
      { hh: '12', temp: 20 },
      { hh: '14', temp: 20 },
      { hh: '16', temp: 18 },
      { hh: '18', temp: 16 },
      { hh: '20', temp: 15 },
    ];
  }, [weatherSnap?.hours]);

  const pvDays = useMemo(() => {
    const limit = weatherCardSize === 'tall' ? 4 : 3;
    const fmtWeekday = (iso: string, fallbackOffset: number) => {
      try {
        const dt = iso ? new Date(`${iso}T12:00:00`) : new Date(Date.now() + fallbackOffset * 86400_000);
        return new Intl.DateTimeFormat(lang, { weekday: 'short' }).format(dt);
      } catch {
        return ['Mon', 'Tue', 'Wed', 'Thu'][fallbackOffset] ?? 'Day';
      }
    };
    if (weatherSnap?.days?.length) {
      return weatherSnap.days.slice(0, limit).map((d, idx) => ({
        d: idx === 0 ? t('island.weatherNow') : fmtWeekday(d.date, idx),
        c: d.code ?? 0,
        lo: d.lowC ?? 12,
        hi: d.highC ?? 24,
      }));
    }
    const sample = [
      { d: t('island.weatherNow'), c: 0, lo: 11, hi: 24 },
      { d: fmtWeekday('', 1), c: 2, lo: 12, hi: 25 },
      { d: fmtWeekday('', 2), c: 61, lo: 13, hi: 22 },
      { d: fmtWeekday('', 3), c: 2, lo: 12, hi: 23 },
    ];
    return sample.slice(0, limit);
  }, [lang, t, weatherCardSize, weatherSnap?.days]);

  if (!settings) return null;

  const scaleFactor = sizeMode === 'compact' ? 0.91 : sizeMode === 'large' ? 1.08 : 1;
  const isFloating = toolbar || style === 'floating';
  const previewWeather = weatherCompact && enabledWidgets.includes('weather');
  const previewControls = enabledWidgets.includes('controls');

  // 计算实时舞台中预览胶囊的形状
  const previewShape = (() => {
    switch (scene) {
      case 'ticker':
        return { w: 204, h: 32, r: isFloating ? 16 : 12 };
      case 'compact':
        return toolbar ? toolbarClock : { w: 204, h: 32, r: isFloating ? 16 : 12 };
      case 'lyric':
        return { w: lyricPill && showMedia ? 292 : 204, h: 32, r: isFloating ? 16 : 12 };
      case 'weather':
        return weatherCardSize === 'tall'
          ? { w: 266, h: 214, r: 24 }
          : weatherCardSize === 'medium'
            ? { w: 292, h: 184, r: 24 }
            : { w: 332, h: 138, r: 22 };
      case 'focus':
        return { w: 330, h: 134, r: 24 };
      case 'media':
        return { w: 332, h: 146, r: 24 };
      case 'alert':
        return { w: 318, h: 56, r: 22 };
    }
  })();

  const topR = isFloating ? previewShape.r : 0;
  const pvTemp = weatherSnap?.temperature ?? 24;
  const pvCode = weatherSnap?.weatherCode ?? 0;
  const pvDay = weatherSnap?.isDay ?? true;
  const pvCity = weatherSnap?.displayName || (lang.startsWith('zh') ? '上海' : lang.startsWith('ja') ? '東京' : 'Amsterdam');
  const pvTheme = weatherHeroTheme(pvCode, pvDay);

  return (
    <div className="ist-page">
      <div className="ist-inner">
        {/* 顶栏 */}
      <header className="ist-head">
        <div className="ist-head__left">
          <ZhHeading as="h1" className="ist-head__title">
            {t('islandStudio.title')}
          </ZhHeading>
          <p className="ist-head__sub">{t('islandStudio.subtitle')}</p>
        </div>
        <div className="ist-head__acts">
          <div className="ist-master">
            <i className={`ist-master__dot${enabled ? ' is-on' : ''}`} aria-hidden="true" />
            <span>{enabled ? t('islandStudio.statusOn') : t('islandStudio.statusOff')}</span>
            <Switch
              checked={enabled}
              onChange={(v) => set((d) => void (d.island.enabled = v))}
              label={t('settings.island.enabled')}
            />
          </div>
          <button
            type="button"
            className="ist-gear-btn"
            onClick={() => void broadcast('navigate', 'settings:island')}
          >
            <SettingsIcon size={13} strokeWidth={1.9} />
            <span>{t('islandStudio.moreSettings')}</span>
          </button>
        </div>
      </header>

      <div className="ist-tab-bar">
        <Segmented<'studio' | 'notifications' | 'developer'>
          value={developerMode || studioTab !== 'developer' ? studioTab : 'studio'}
          onChange={setStudioTab}
          options={
            developerMode
              ? [
                  { value: 'studio', label: t('islandStudio.tabStudio') },
                  { value: 'notifications', label: t('islandStudio.tabNotifications') },
                  { value: 'developer', label: t('islandStudio.tabDeveloper') },
                ]
              : [
                  { value: 'studio', label: t('islandStudio.tabStudio') },
                  { value: 'notifications', label: t('islandStudio.tabNotifications') },
                ]
          }
        />
      </div>

      {studioTab === 'developer' && developerMode ? (
        <IslandDeveloperPane
          settings={settings}
          set={set}
          onCloseDeveloperMode={() => {
            setStudioTab('studio');
            set((d) => void (d.island.developerMode = false));
          }}
        />
      ) : studioTab === 'notifications' ? (
        <IslandNotificationsPane settings={settings} set={set} style={style} glass={glass} />
      ) : (
        <>
      {/* 区域 1：实时桌面交互预览舞台 */}
      <section className="ist-stage-card" aria-label={t('islandStudio.liveStage')}>
        <div className={`ist-stage${toolbar ? ' is-toolbar' : ''}${scene === 'weather' && weatherCardSize !== 'compact' ? ' is-tall' : ''}${!enabled ? ' is-off' : ''}`}>
          <div className="ist-menubar" aria-hidden="true">
            {!toolbar && (
              <>
                <div className="ist-menubar__l">
                  <span>ClipFlow</span>
                  <span className="ist-menubar__dim">{t('nav.island')}</span>
                </div>
                <div className="ist-menubar__r cn-numeric">
                  <Wifi size={11} />
                  <span>12:00</span>
                </div>
              </>
            )}
          </div>

          <div
            className={`ist-preview-wrap${isFloating ? ' is-floating' : ''}${!enabled ? ' is-disabled' : ''}`}
            style={{
              transform: enabled ? `scale(${scaleFactor})` : `translateY(-6px) scale(${scaleFactor * 0.95})`,
              transformOrigin: 'top center',
            }}
          >
            <motion.div
              className={`ist-preview-pill${glass ? ' is-glass' : ''}${livingIcons ? ' is-living-icons' : ''}`}
              initial={false}
              animate={{
                width: previewShape.w,
                height: previewShape.h,
                borderTopLeftRadius: topR,
                borderTopRightRadius: topR,
                borderBottomLeftRadius: previewShape.r,
                borderBottomRightRadius: previewShape.r,
              }}
              transition={{ type: 'spring', stiffness: 420, damping: 32 }}
            >
              {toolbar && (
                <>
                  <div className="ist-tools ist-tools--left" aria-hidden="true">
                    {(previewWeather || previewControls) && (
                      <span>
                        {previewWeather && <><WeatherGlyph code={pvCode} isDay={pvDay} size={16} />{formatTempFigure(pvTemp, weatherUnit)}°</>}
                        {previewControls && <><Wifi size={14} /><Bluetooth size={14} color="#8af1dd" /></>}
                      </span>
                    )}
                    {enabledWidgets.includes('system') && (
                      <span><MemoryStick size={14} color="#b69cff" />75%<em>23.2 GB</em><i /></span>
                    )}
                    {enabledWidgets.includes('focus') && <span className="ist-tool-extra"><Timer size={14} color="#ffae45" />25:00</span>}
                  </div>
                  <div className="ist-tools ist-tools--right" aria-hidden="true">
                    <span>
                      <LayoutGrid size={15} color="#5bc0ff" /><Search size={14} /><ClipboardCopy size={14} />
                    </span>
                    {previewControls && <span><SlidersHorizontal size={14} /></span>}
                    {enabledWidgets.includes('screentime') && settings.screenRecord?.islandSync !== false && (
                      <span><Hourglass size={14} color="#8af1dd" /></span>
                    )}
                    <span className="ist-tool-extra"><Ruler size={14} color="#efd580" />0.621 mi</span>
                  </div>
                </>
              )}
              {!isFloating && (
                <>
                  <svg className="ist-flare ist-flare--l" viewBox="0 0 12 12" aria-hidden="true">
                    <path d="M0 0 H12 V12 A12 12 0 0 0 0 0 Z" fill={glass ? 'rgba(14, 15, 20, 0.68)' : '#000'} />
                  </svg>
                  <svg className="ist-flare ist-flare--r" viewBox="0 0 12 12" aria-hidden="true">
                    <path d="M0 0 H12 V12 A12 12 0 0 0 0 0 Z" fill={glass ? 'rgba(14, 15, 20, 0.68)' : '#000'} />
                  </svg>
                </>
              )}

              <div className="ist-preview-pill__inner">
                {scene === 'ticker' && (() => {
                  const slot = pvTickerSlots[pvTickerIdx % pvTickerSlots.length]!;
                  const SlotIcon = TICKER_SLOT_META[slot.kind]?.icon ?? Clock3;
                  return (
                    <div className="ist-pv-compact cn-numeric">
                      {slot.iconKind === 'weather' ? (
                        <WeatherGlyph code={slot.weatherCode ?? pvCode} isDay={slot.weatherIsDay ?? pvDay} size={16} variant="color" />
                      ) : (
                        <SlotIcon size={14} style={{ color: slot.color, flexShrink: 0 }} />
                      )}
                      {slot.iconKind === 'media' ? (
                        <span className="ist-pv-eq" aria-hidden="true">
                          <i style={{ height: 6 }} />
                          <i style={{ height: 11 }} />
                          <i style={{ height: 8 }} />
                          <i style={{ height: 10 }} />
                        </span>
                      ) : (
                        <span style={{ color: slot.kind === 'timers' ? slot.color : undefined }}>{slot.value}</span>
                      )}
                    </div>
                  );
                })()}

                {scene === 'compact' && (
                  <div className="ist-pv-compact cn-numeric">
                    {toolbar ? (
                      <><span className="ist-clock-date">{toolbarDate(Date.now(), lang)}</span><strong>{formatClock(Date.now())}</strong></>
                    ) : weatherCompact ? (
                      <>
                        <WeatherGlyph code={pvCode} isDay={pvDay} size={16} variant="color" />
                        <span>{formatTemp(pvTemp, weatherUnit)}</span>
                      </>
                    ) : (
                      <>
                        <CalendarCheck2 size={14} style={{ color: '#30d158' }} />
                        <span>12:00</span>
                      </>
                    )}
                  </div>
                )}

                {scene === 'lyric' && (
                  <div className="ist-pv-compact">
                    <Music2 size={14} style={{ color: '#ff4560', flexShrink: 0 }} />
                    {lyricPill && showMedia && (
                      <span className="ist-pv-compact__lyric">{t('islandStudio.sampleLyric')}</span>
                    )}
                    <span className="ist-pv-eq" aria-hidden="true">
                      <i style={{ height: 6 }} />
                      <i style={{ height: 11 }} />
                      <i style={{ height: 8 }} />
                      <i style={{ height: 10 }} />
                    </span>
                  </div>
                )}

                {scene === 'weather' && (
                  <div className={`ist-pv-weather-mini${weatherCardSize !== 'compact' ? ' is-stacked' : ''}`}>
                    <div
                      className="ist-pv-w-hero"
                      style={
                        {
                          '--w-bg': pvTheme.bg,
                          '--w-ink': pvTheme.ink,
                        } as React.CSSProperties
                      }
                    >
                      <div className="ist-pv-w-hero__top">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <WeatherGlyph code={pvCode} isDay={pvDay} size={15} variant="mono" />
                          <span>{weatherConditionLabel(pvCode, lang)}</span>
                        </span>
                        {weatherCardSize !== 'compact' && <span className="ist-pv-w-hero__city">{pvCity}</span>}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 8 }}>
                        <span className="ist-pv-w-hero__num cn-numeric">{formatTempFigure(pvTemp, weatherUnit)}°</span>
                        {weatherCardSize === 'compact' && <span className="ist-pv-w-hero__city">{pvCity}</span>}
                      </div>
                      {weatherCardSize !== 'compact' && (
                        <div className="ist-pv-w-hero__hours cn-numeric">
                          {pvHours.map((h, idx) => (
                            <span key={idx}>
                              {h.hh} · {formatTempFigure(h.temp, weatherUnit)}°
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="ist-pv-w-list cn-numeric">
                      {pvDays.map((row, idx) => (
                        <div key={idx} className="ist-pv-w-row">
                          <span>{row.d}</span>
                          <WeatherGlyph code={row.c} isDay size={13} variant="color" />
                          <span>
                            <em>{formatTempFigure(row.lo, weatherUnit)}</em>
                            <strong>{formatTempFigure(row.hi, weatherUnit)}</strong>
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {scene === 'focus' && (
                  <div className="ist-pv-focus">
                    <div className="ist-pv-focus__top">
                      <span className="ist-pv-focus__pill">{t('island.focusMode')}</span>
                      <span className="ist-pv-focus__pill is-dim">{t('island.breakMode')}</span>
                    </div>
                    <div className="ist-pv-focus__ruler" aria-hidden="true">
                      {Array.from({ length: 19 }, (_, i) => (
                        <i key={i} className={i === 9 ? 'is-mid' : undefined} style={{ height: i === 9 ? 26 : i % 5 === 0 ? 18 : 11 }} />
                      ))}
                    </div>
                    <div className="ist-pv-focus__bot">
                      <span className="ist-pv-focus__cta">{t('island.startFocus')}</span>
                      <strong className="ist-pv-focus__time cn-numeric">25:00</strong>
                    </div>
                  </div>
                )}

                {scene === 'media' && (
                  <div className="ist-pv-media">
                    <div className="ist-pv-media__row">
                      <span className="ist-pv-media__art">
                        <Music2 size={18} />
                      </span>
                      <div className="ist-pv-media__meta">
                        <strong>Blinding Lights</strong>
                        <span>The Weeknd</span>
                      </div>
                      <span className="ist-pv-eq" aria-hidden="true">
                        <i style={{ height: 6 }} />
                        <i style={{ height: 12 }} />
                        <i style={{ height: 8 }} />
                        <i style={{ height: 10 }} />
                      </span>
                    </div>
                    <div className="ist-pv-media__bar">
                      <i />
                    </div>
                    <div className="ist-pv-media__ctrls" aria-hidden="true">
                      <SkipBack size={14} fill="currentColor" strokeWidth={0} />
                      <Pause size={16} fill="currentColor" strokeWidth={0} />
                      <SkipForward size={14} fill="currentColor" strokeWidth={0} />
                    </div>
                  </div>
                )}

                {scene === 'alert' && (
                  <div className="ist-pv-banner">
                    <span className="ist-pv-banner__ico">
                      <CloudRain size={15} />
                    </span>
                    <div className="ist-pv-banner__txt">
                      <strong>{t('islandStudio.sampleAlertTitle')}</strong>
                      <span>{t('islandStudio.sampleAlertSub')}</span>
                    </div>
                  </div>
                )}
              </div>
            </motion.div>
          </div>
        </div>

        <div className="ist-stage-bar">
          <div className="ist-stage-tabs" role="tablist" aria-label={t('islandStudio.previewScenes')}>
            {(
              [
                ['ticker', t('islandStudio.sceneTicker')],
                ['compact', t('islandStudio.sceneCompact')],
                ['lyric', t('islandStudio.sceneLyric')],
                ['weather', t('islandStudio.sceneWeather')],
                ['focus', t('islandStudio.sceneFocus')],
                ['media', t('islandStudio.sceneMedia')],
                ['alert', t('islandStudio.sceneAlert')],
              ] as [PreviewScene, string][]
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={scene === k}
                className={`ist-stage-tab${scene === k ? ' is-active' : ''}`}
                onClick={() => setScene(k)}
              >
                {label}
              </button>
            ))}
          </div>
          <span className="ist-stage-meta">{t('islandStudio.liveSyncHint')}</span>
        </div>
      </section>

      {/* 区域 2：外观形态与材质尺寸可视化选卡 */}
      {!isMac && (
        <section className="ist-card ist-toolbar-setting">
          <div className="ist-live-row__l">
            <span className="ist-live-row__ico" style={{ background: '#3478f6' }}>
              <LayoutGrid size={14} />
            </span>
            <div className="ist-live-row__txt">
              <strong>{t('islandStudio.toolbar')}</strong>
              <span>{t('islandStudio.toolbarHint')}</span>
            </div>
          </div>
          <Switch
            checked={toolbar}
            onChange={(value) => {
              if (value) setScene('compact');
              set((draft) => void (draft.island.toolbarEnabled = value));
            }}
            label={t('islandStudio.toolbar')}
          />
        </section>
      )}
      <div className="ist-grid-2">
        <section className="ist-card">
          <div className="ist-card__head">
            <div>
              <h2 className="ist-card__title">{t('settings.island.style')}</h2>
              <p className="ist-card__sub">{t('settings.island.styleDesc')}</p>
            </div>
          </div>
          <div className="ist-pick-grid">
            <button
              type="button"
              className={`ist-visual-opt${style === 'attached' ? ' is-selected' : ''}`}
              onClick={() => set((d) => void (d.island.style = 'attached'))}
            >
              <span className="ist-visual-opt__thumb" aria-hidden="true">
                <span className="ist-thumb-notch">
                  <i className="ist-thumb-dot" />
                  <i className="ist-thumb-bar" />
                </span>
              </span>
              <span className="ist-visual-opt__meta">
                <strong>{t('settings.island.styleAttached')}</strong>
                {style === 'attached' && (
                  <span className="ist-chk-badge">
                    <Check size={10} strokeWidth={3} />
                  </span>
                )}
              </span>
              <span className="ist-visual-opt__desc">{t('islandStudio.styleAttachedHint')}</span>
            </button>

            <button
              type="button"
              className={`ist-visual-opt${style === 'floating' ? ' is-selected' : ''}`}
              onClick={() => set((d) => void (d.island.style = 'floating'))}
            >
              <span className="ist-visual-opt__thumb" aria-hidden="true">
                <span className="ist-thumb-float">
                  <i className="ist-thumb-dot" />
                  <i className="ist-thumb-bar" />
                </span>
              </span>
              <span className="ist-visual-opt__meta">
                <strong>{t('settings.island.styleFloating')}</strong>
                {style === 'floating' && (
                  <span className="ist-chk-badge">
                    <Check size={10} strokeWidth={3} />
                  </span>
                )}
              </span>
              <span className="ist-visual-opt__desc">{t('islandStudio.styleFloatingHint')}</span>
            </button>
          </div>
        </section>

        <section className="ist-card">
          <div className="ist-card__head">
            <div>
              <h2 className="ist-card__title">{t('islandStudio.surfaceAndSize')}</h2>
              <p className="ist-card__sub">{t('settings.island.glassDesc')}</p>
            </div>
          </div>
          <div className="ist-pick-grid">
            <button
              type="button"
              className={`ist-visual-opt${!glass ? ' is-selected' : ''}`}
              onClick={() => set((d) => void (d.island.glass = false))}
            >
              <span className="ist-visual-opt__thumb" aria-hidden="true">
                <span className="ist-thumb-pill-solid" />
              </span>
              <span className="ist-visual-opt__meta">
                <strong>{t('islandStudio.materialObsidian')}</strong>
                {!glass && (
                  <span className="ist-chk-badge">
                    <Check size={10} strokeWidth={3} />
                  </span>
                )}
              </span>
            </button>

            <button
              type="button"
              className={`ist-visual-opt${glass ? ' is-selected' : ''}`}
              onClick={() => set((d) => void (d.island.glass = true))}
            >
              <span className="ist-visual-opt__thumb" aria-hidden="true">
                <span className="ist-thumb-pill-glass" />
              </span>
              <span className="ist-visual-opt__meta">
                <strong>{t('settings.island.glass')}</strong>
                {glass && (
                  <span className="ist-chk-badge">
                    <Check size={10} strokeWidth={3} />
                  </span>
                )}
              </span>
            </button>
          </div>

          <div className="ist-size-row">
            <div className="ist-size-row__label">
              <strong>{t('settings.island.sizeMode')}</strong>
              <span>{t('islandStudio.sizeShortDesc')}</span>
            </div>
            <Segmented
              value={sizeMode}
              options={[
                { value: 'auto' as IslandSizeMode, label: t('settings.island.sizeAuto') },
                { value: 'compact' as IslandSizeMode, label: t('settings.island.sizeCompact') },
                { value: 'standard' as IslandSizeMode, label: t('settings.island.sizeStandard') },
                { value: 'large' as IslandSizeMode, label: t('settings.island.sizeLarge') },
              ]}
              onChange={(v) => set((d) => void (d.island.sizeMode = v))}
            />
          </div>
        </section>
      </div>

      {/* 区域 2.5：收起态展示模式（经典单槽 vs 缺口循环）与常态轮播槽自定义 */}
      <section className="ist-card">
        <div className="ist-card__head">
          <div>
            <h2 className="ist-card__title">{t('islandStudio.collapsedModeTitle')}</h2>
            <p className="ist-card__sub">{t('islandStudio.collapsedModeDesc')}</p>
          </div>
          {collapsedMode === 'ticker' && (
            <button type="button" className="ist-reset-link" onClick={resetTickerOrder}>
              {t('islandStudio.resetOrder')}
            </button>
          )}
        </div>

        <div className="ist-pick-grid">
          <button
            type="button"
            className={`ist-visual-opt${collapsedMode === 'ticker' ? ' is-selected' : ''}`}
            onClick={() => {
              setScene('ticker');
              set((d) => void (d.island.collapsedMode = 'ticker'));
            }}
          >
            <span className="ist-visual-opt__thumb" aria-hidden="true">
              <span className="ist-thumb-ticker">
                <i className="ist-thumb-ticker__ring" />
                <i className="ist-thumb-ticker__num" />
              </span>
            </span>
            <span className="ist-visual-opt__meta">
              <strong>{t('islandStudio.modeTicker')}</strong>
              {collapsedMode === 'ticker' && (
                <span className="ist-chk-badge">
                  <Check size={10} strokeWidth={3} />
                </span>
              )}
            </span>
            <span className="ist-visual-opt__desc">{t('islandStudio.modeTickerDesc')}</span>
          </button>

          <button
            type="button"
            className={`ist-visual-opt${collapsedMode === 'classic' ? ' is-selected' : ''}`}
            onClick={() => {
              setScene('compact');
              set((d) => void (d.island.collapsedMode = 'classic'));
            }}
          >
            <span className="ist-visual-opt__thumb" aria-hidden="true">
              <span className="ist-thumb-classic-wrap">
                <span className="ist-thumb-notch">
                  <i className="ist-thumb-dot" />
                  <i className="ist-thumb-bar" />
                </span>
                <i className="ist-thumb-orb" />
              </span>
            </span>
            <span className="ist-visual-opt__meta">
              <strong>{t('islandStudio.modeClassic')}</strong>
              {collapsedMode === 'classic' && (
                <span className="ist-chk-badge">
                  <Check size={10} strokeWidth={3} />
                </span>
              )}
            </span>
            <span className="ist-visual-opt__desc">{t('islandStudio.modeClassicDesc')}</span>
          </button>
        </div>

        {collapsedMode === 'ticker' && (
          <>
            <div className="ist-ticker-prefs" onMouseEnter={() => setScene('ticker')}>
              <div className="ist-size-row">
                <div className="ist-size-row__label">
                  <strong>{t('islandStudio.tickerTimersPriority')}</strong>
                  <span>{t('islandStudio.tickerTimersPriorityDesc')}</span>
                </div>
                <Segmented
                  value={tickerTimersPriority}
                  options={[
                    { value: 'timers_only' as IslandTickerTimersPriority, label: t('islandStudio.tickerPriorityTimersOnly') },
                    { value: 'mix' as IslandTickerTimersPriority, label: t('islandStudio.tickerPriorityMix') },
                  ]}
                  onChange={(v) => set((d) => void (d.island.tickerTimersPriority = v))}
                />
              </div>

              <div className="ist-size-row">
                <div className="ist-size-row__label">
                  <strong>{t('islandStudio.tickerInterval')}</strong>
                  <span>{t('islandStudio.tickerIntervalDesc')}</span>
                </div>
                <Segmented
                  value={String(tickerIntervalSec)}
                  options={[
                    { value: '3', label: '3s' },
                    { value: '5', label: '5s' },
                    { value: '8', label: '8s' },
                    { value: '12', label: '12s' },
                    { value: '0', label: t('islandStudio.tickerIntervalManual') },
                  ]}
                  onChange={(v) => set((d) => void (d.island.tickerIntervalSec = Number(v)))}
                />
              </div>
            </div>

            <div className="ist-ticker-deck" onMouseEnter={() => setScene('ticker')}>
              <div className="ist-ticker-deck__head">
                <strong>
                  {t('islandStudio.tickerSlotsTitle')} · {tickerItems.length}/{ALL_TICKER_SLOTS.length}
                </strong>
                <span>{t('islandStudio.tickerSlotsDesc')}</span>
              </div>
              <div className="ist-ticker-grid">
                {orderedTickerSlots.map((id) => {
                  const meta = TICKER_SLOT_META[id];
                  const Icon = meta.icon;
                  const idx = tickerItems.indexOf(id);
                  const on = idx >= 0;
                  return (
                    <div key={id} className={`ist-tchip${on ? ' is-on' : ' is-off'}`}>
                      <div className="ist-tchip__top">
                        <span className="ist-tchip__ico" style={{ background: meta.bg }}>
                          <Icon size={14} strokeWidth={2.1} />
                        </span>
                        <div className="ist-tchip__meta">
                          <strong>{t(`islandStudio.tickerSlot.${id}`)}</strong>
                          <span>{t(`islandStudio.tickerSlotDesc.${id}`)}</span>
                        </div>
                        <Switch
                          checked={on}
                          disabled={on && tickerItems.length <= 1}
                          onChange={(v) => toggleTickerSlot(id, v)}
                          label={t(`islandStudio.tickerSlot.${id}`)}
                        />
                      </div>
                      <div className="ist-wcard__foot">
                        <span className="ist-wcard__order cn-numeric">
                          {on ? `#${idx + 1}` : t('islandStudio.widgetHidden')}
                        </span>
                        {on && (
                          <span className="ist-wcard__moves">
                            <button
                              type="button"
                              className="ist-wcard__mbtn"
                              aria-label={t('islandStudio.moveLeft')}
                              disabled={idx === 0}
                              onClick={() => moveTickerSlot(id, -1)}
                            >
                              <ChevronLeft size={13} />
                            </button>
                            <button
                              type="button"
                              className="ist-wcard__mbtn"
                              aria-label={t('islandStudio.moveRight')}
                              disabled={idx === tickerItems.length - 1}
                              onClick={() => moveTickerSlot(id, 1)}
                            >
                              <ChevronRight size={13} />
                            </button>
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        )}
      </section>

      {/* 区域 3：小组件可视化拼装与自定义排序板 */}
      <section className="ist-card">
        <div className="ist-card__head">
          <div>
            <h2 className="ist-card__title">
              {t('islandStudio.widgetsDeck')} · {enabledWidgets.length}/{ISLAND_WIDGETS.length}
            </h2>
            <p className="ist-card__sub">{t('islandStudio.widgetsDeckDesc')}</p>
          </div>
          {isCustomOrder && (
            <button type="button" className="ist-reset-link" onClick={resetWidgetOrder}>
              {t('islandStudio.resetOrder')}
            </button>
          )}
        </div>

        <div className="ist-widgets-grid">
          {orderedCards.map((id) => {
            const meta = WIDGET_META[id];
            const Icon = meta.icon;
            const idx = enabledWidgets.indexOf(id);
            const on = idx >= 0;
            return (
              <div key={id} className={`ist-wcard${on ? ' is-on' : ' is-off'}`}>
                <div className="ist-wcard__top">
                  <span className="ist-wcard__ico" style={{ background: meta.bg }}>
                    <Icon size={17} strokeWidth={2} />
                  </span>
                  <Switch
                    checked={on}
                    disabled={on && enabledWidgets.length <= 1}
                    onChange={(v) => toggleWidget(id, v)}
                    label={t(`island.${id}`)}
                  />
                </div>
                <div className="ist-wcard__name">{t(`island.${id}`)}</div>
                <div className="ist-wcard__desc">{t(meta.descKey)}</div>
                <div className="ist-wcard__foot">
                  <span className="ist-wcard__order cn-numeric">
                    {on ? `#${idx + 1}` : t('islandStudio.widgetHidden')}
                  </span>
                  {on && (
                    <span className="ist-wcard__moves">
                      <button
                        type="button"
                        className="ist-wcard__mbtn"
                        aria-label={t('islandStudio.moveLeft')}
                        disabled={idx === 0}
                        onClick={() => moveWidget(id, -1)}
                      >
                        <ChevronLeft size={13} />
                      </button>
                      <button
                        type="button"
                        className="ist-wcard__mbtn"
                        aria-label={t('islandStudio.moveRight')}
                        disabled={idx === enabledWidgets.length - 1}
                        onClick={() => moveWidget(id, 1)}
                      >
                        <ChevronRight size={13} />
                      </button>
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 区域 4：实时活动体验 + 天气三档卡片与城市工作台 */}
      <div className="ist-grid-2">
        <section className="ist-card">
          <div className="ist-card__head">
            <div>
              <h2 className="ist-card__title">{t('islandStudio.liveActivities')}</h2>
              <p className="ist-card__sub">{t('islandStudio.liveActivitiesDesc')}</p>
            </div>
          </div>

          <div className="ist-live-list">
            <div className="ist-live-row" onMouseEnter={() => setScene('media')}>
              <div className="ist-live-row__l">
                <span className="ist-live-row__ico" style={{ background: '#ff375f' }}>
                  <Music2 size={14} />
                </span>
                <div className="ist-live-row__txt">
                  <strong>{t('settings.island.showMedia')}</strong>
                  <span>{t('settings.island.showMediaDesc')}</span>
                </div>
              </div>
              <Switch
                checked={showMedia}
                onChange={(v) => set((d) => void (d.island.showMedia = v))}
                label={t('settings.island.showMedia')}
              />
            </div>

            <div className={`ist-live-row${!showMedia ? ' is-dim' : ''}`} onMouseEnter={() => setScene('lyric')}>
              <div className="ist-live-row__l">
                <span className="ist-live-row__ico" style={{ background: '#af52de' }}>
                  <Sparkles size={14} />
                </span>
                <div className="ist-live-row__txt">
                  <strong>{t('settings.island.lyricPill')}</strong>
                  <span>{t('settings.island.lyricPillDesc')}</span>
                </div>
              </div>
              <Switch
                checked={lyricPill}
                disabled={!showMedia}
                onChange={(v) => set((d) => void (d.island.lyricPill = v))}
                label={t('settings.island.lyricPill')}
              />
            </div>

            <div className="ist-live-row" onMouseEnter={() => setScene('alert')}>
              <div className="ist-live-row__l">
                <span className="ist-live-row__ico" style={{ background: '#0a84ff' }}>
                  <Volume2 size={14} />
                </span>
                <div className="ist-live-row__txt">
                  <strong>{t('settings.island.showHud')}</strong>
                  <span>{t('settings.island.showHudDesc')}</span>
                </div>
              </div>
              <Switch
                checked={showHud}
                onChange={(v) => set((d) => void (d.island.showHud = v))}
                label={t('settings.island.showHud')}
              />
            </div>

            <div className="ist-live-row" onMouseEnter={() => setScene('alert')}>
              <div className="ist-live-row__l">
                <span className="ist-live-row__ico" style={{ background: '#5856d6' }}>
                  <VolumeX size={14} />
                </span>
                <div className="ist-live-row__txt">
                  <strong>{t('settings.island.hideSystemVolumeOsd')}</strong>
                  <span>{t('settings.island.hideSystemVolumeOsdDesc')}</span>
                </div>
              </div>
              <Switch
                checked={hideSystemVolumeOsd}
                disabled={!showHud}
                onChange={(v) => set((d) => void (d.island.hideSystemVolumeOsd = v))}
                label={t('settings.island.hideSystemVolumeOsd')}
              />
            </div>

            <div className="ist-live-row">
              <div className="ist-live-row__l">
                <span className="ist-live-row__ico" style={{ background: '#ff9500' }}>
                  <ClipboardCopy size={14} />
                </span>
                <div className="ist-live-row__txt">
                  <strong>{t('settings.island.showCopy')}</strong>
                  <span>{t('settings.island.showCopyDesc')}</span>
                </div>
              </div>
              <Switch
                checked={showCopy}
                onChange={(v) => set((d) => void (d.island.showCopy = v))}
                label={t('settings.island.showCopy')}
              />
            </div>

            <div className="ist-live-row">
              <div className="ist-live-row__l">
                <span className="ist-live-row__ico" style={{ background: '#34c759' }}>
                  <Bell size={14} />
                </span>
                <div className="ist-live-row__txt">
                  <strong>{t('settings.island.replaceToasts')}</strong>
                  <span>{t('settings.island.replaceToastsDesc')}</span>
                </div>
              </div>
              <Switch
                checked={replaceToasts}
                onChange={(v) => set((d) => void (d.island.replaceToasts = v))}
                label={t('settings.island.replaceToasts')}
              />
            </div>
          </div>
        </section>

        <section className="ist-card" onMouseEnter={() => setScene('weather')}>
          <div className="ist-card__head">
            <div>
              <h2 className="ist-card__title">{t('islandStudio.weatherStudio')}</h2>
              <p className="ist-card__sub">{t('islandStudio.weatherStudioDesc')}</p>
            </div>
            <Segmented
              value={weatherUnit}
              options={[
                { value: 'c' as WeatherUnit, label: '°C' },
                { value: 'f' as WeatherUnit, label: '°F' },
              ]}
              onChange={(v) => set((d) => void (d.island.weatherUnit = v))}
            />
          </div>

          {/* 天气三档卡片可视化形态选择（同步控制灵动岛） */}
          <div className="ist-pick-grid is-3" onMouseEnter={() => setScene('weather')}>
            {(
              [
                ['compact', t('islandStudio.wSizeCompact'), '458×198'],
                ['medium', t('islandStudio.wSizeMedium'), '428×352'],
                ['tall', t('islandStudio.wSizeTall'), '396×438'],
              ] as [WeatherCardSize, string, string][]
            ).map(([sz, label, dim]) => (
              <button
                key={sz}
                type="button"
                className={`ist-visual-opt${weatherCardSize === sz ? ' is-selected' : ''}`}
                onClick={() => {
                  setScene('weather');
                  set((d) => void (d.island.weatherCardSize = sz));
                }}
              >
                <span className="ist-visual-opt__thumb is-weather-thumb" aria-hidden="true">
                  <span className={`ist-wthumb ist-wthumb--${sz}`}>
                    <span className="ist-wthumb__color" />
                    <span className="ist-wthumb__dark">
                      <i />
                      <i />
                      <i />
                    </span>
                  </span>
                </span>
                <span className="ist-visual-opt__meta">
                  <strong>{label}</strong>
                  {weatherCardSize === sz && (
                    <span className="ist-chk-badge">
                      <Check size={10} strokeWidth={3} />
                    </span>
                  )}
                </span>
                <span className="ist-visual-opt__desc cn-numeric">{dim}</span>
              </button>
            ))}
          </div>

          <div className="ist-w-toggles">
            <div className="ist-live-row" onMouseEnter={() => setScene('compact')}>
              <div className="ist-live-row__txt">
                <strong>{t('settings.island.weatherCompact')}</strong>
                <span>{t('settings.island.weatherCompactDesc')}</span>
              </div>
              <Switch
                checked={weatherCompact}
                onChange={(v) => set((d) => void (d.island.weatherCompact = v))}
                label={t('settings.island.weatherCompact')}
              />
            </div>
            <div className="ist-live-row" onMouseEnter={() => setScene('alert')}>
              <div className="ist-live-row__txt">
                <strong>{t('settings.island.weatherRainAlerts')}</strong>
                <span>{t('settings.island.weatherRainAlertsDesc')}</span>
              </div>
              <Switch
                checked={weatherRainAlerts}
                onChange={(v) => set((d) => void (d.island.weatherRainAlerts = v))}
                label={t('settings.island.weatherRainAlerts')}
              />
            </div>
            <div className="ist-live-row">
              <div className="ist-live-row__txt">
                <strong>{t('settings.island.weatherWarnings')}</strong>
                <span>{t('settings.island.weatherWarningsDesc')}</span>
              </div>
              <Switch
                checked={weatherWarnings}
                onChange={(v) => set((d) => void (d.island.weatherWarnings = v))}
                label={t('settings.island.weatherWarnings')}
              />
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <strong style={{ font: 'var(--cn-text-callout)', fontWeight: 600, color: 'var(--cn-label)' }}>
              {t('settings.island.weatherCities')}
            </strong>
            <IslandWeatherCitiesControl settings={settings} set={set} align="start" />
          </div>
        </section>
      </div>
        </>
      )}
      </div>
    </div>
  );
}
