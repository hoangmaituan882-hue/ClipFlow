import './island-toolbar.css';

import { useQuery } from '@tanstack/react-query';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'framer-motion';
import {
  Bluetooth, BluetoothOff, CalendarDays, ChartNoAxesColumn, Layers, ListChecks, MemoryStick, Pause, Pin,
  Ruler, Scan, Search, Shield, SlidersHorizontal, Timer, Wifi, WifiOff, X,
} from 'lucide-react';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { island } from '@/lib/ipc/workspace';
import { assetUrl } from '@/lib/platform';
import type { IslandScreenTimePayload, IslandSystemSnapshot, ToolbarApp, WeatherSnapshot, WeatherUnit } from '@/lib/types';
import { dayKeyOf, formatDuration } from '@/views/screen-time/format';

import { focusAccentColor, formatClock, formatMemGb, formatPomodoroClock, yearProgress, type FocusState, type IslandPanelId } from './islandData';
import type { ControlsSubView } from './IslandControlsPanel';
import { CLOSE_SPRING, OPEN_SPRING, peekDelay } from './islandMotion';
import type { RegionRect } from './regionSender';
import { toolbarDropdown, toolbarLayout, toolbarPopover, type ToolbarItem, type ToolbarPanel } from './toolbarLayout';
import { UnitPanel, unitResult, unitSummary, defaultConversion } from './UnitPanel';
import { WeatherGlyph } from './WeatherGlyph';
import { formatTemp, formatTempFigure, weatherConditionLabel } from './weatherUtils';

interface ToolbarProps {
  width: number;
  centerWidth: number;
  centerIsClock: boolean;
  panels: IslandPanelId[];
  active: ToolbarPanel | null;
  panelShape: { w: number; h: number } | null;
  children?: ReactNode;
  pendingTodos: number;
  busy: boolean;
  onUnitTyping: (typing: boolean) => void;
  controlsSub: ControlsSubView;
  weather: WeatherSnapshot | null;
  weatherUnit: WeatherUnit;
  system: IslandSystemSnapshot | null;
  glass: boolean;
  now: number;
  focus: FocusState | null;
  screen: IslandScreenTimePayload | null;
  privacy: boolean;
  shelfCount: number;
  onRegions: (regions: RegionRect[]) => void;
  onPanel: (panel: ToolbarPanel | null, sub?: 'wifi' | 'bluetooth') => void;
  onCapture: () => void;
}

function AppGlyph({ app }: { app: ToolbarApp }) {
  const [failed, setFailed] = useState(false);
  const icon = assetUrl(app.icon);
  return (
    <span className={`itb-app${app.active ? ' is-front' : ''}`}>
      {icon && !failed ? (
        <img src={icon} alt="" draggable={false} onError={() => setFailed(true)} />
      ) : app.name.slice(0, 1)}
    </span>
  );
}

function RecentActivity({ now, data }: { now: number; data: IslandScreenTimePayload }) {
  const { t } = useTranslation();
  const day = dayKeyOf(now);
  const { data: latest } = useQuery({
    queryKey: ['island-recent-activity', day],
    staleTime: 60_000,
    refetchInterval: 60_000,
    gcTime: 90_000,
    retry: false,
    queryFn: island.recentActivity,
  });
  return (
    <div className="itb-activity">
      <div>
        <strong>{t('island.screentime')} · {formatDuration(data.todayActiveMs)}</strong>
        <span>{latest ? `${formatClock(latest.startMs)} – ${formatClock(latest.endMs)}` : formatClock(now)}</span>
      </div>
      <b>{latest?.title || data.appName || t('island.screentime')}</b>
      {latest?.summary ? <p>{latest.summary}</p> : (
        <div className="itb-meter"><i style={{ width: `${Math.min(100, Math.max(0, data.todayFocusPct))}%` }} /></div>
      )}
    </div>
  );
}

const emptyApps: ToolbarApp[] = [];

const calendarDateFmtCache = new Map<string, Intl.DateTimeFormat>();
const controlsDateFmtCache = new Map<string, Intl.DateTimeFormat>();

function getDateFormatter(
  cache: Map<string, Intl.DateTimeFormat>,
  now: number,
  lang: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const locale = lang || undefined;
  const key = `${locale ?? 'default'}|${new Date(now).getTimezoneOffset()}`;
  let fmt = cache.get(key);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat(locale, options);
    } catch {
      fmt = new Intl.DateTimeFormat(undefined, options);
    }
    cache.set(key, fmt);
  }
  return fmt;
}

function formatCalendarDate(now: number, lang: string): string {
  return getDateFormatter(calendarDateFmtCache, now, lang, {
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  }).format(now);
}

function formatControlsDate(now: number, lang: string): string {
  return getDateFormatter(controlsDateFmtCache, now, lang, {
    month: 'short',
    day: 'numeric',
    weekday: 'short',
  }).format(now);
}

function itemKey(entry: ToolbarItem) {
  return entry.tool === 'app' ? `app-${entry.app.handle}` : entry.tool;
}

function DropdownSurface({ box, children, onRegion }: {
  box: ReturnType<typeof toolbarDropdown>;
  children: ReactNode;
  onRegion: (rect: RegionRect | null) => void;
}) {
  const present = useIsPresent();
  const reduce = useReducedMotion();
  const { x, y, width, height, origin } = box;
  useLayoutEffect(() => {
    onRegion({ x, y, width, height });
    return () => onRegion(null);
  }, [x, y, width, height, onRegion]);
  return (
    <div className="itb-bridge" style={{ left: x, top: y, width, height, pointerEvents: present ? 'auto' : 'none' }}>
      <motion.div
        className="itb-dropdown"
        style={{ originX: origin, originY: 0 }}
        initial={reduce ? false : { opacity: 0, scale: 0.84, y: -10 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={reduce ? { duration: 0 } : { ...OPEN_SPRING, opacity: { duration: 0.12 } }}
        exit={{ opacity: 0, scale: 0.91, y: -8, transition: reduce ? { duration: 0 } : { ...CLOSE_SPRING, opacity: { duration: 0.13 } } }}
      >
        {children}
      </motion.div>
    </div>
  );
}

export const IslandToolbar = memo(function IslandToolbar({
  width, centerWidth, centerIsClock, panels, active, controlsSub, weather, weatherUnit, system,
  glass, now, focus, screen, privacy, shelfCount, onRegions, onPanel, onCapture,
  panelShape, pendingTodos, busy, onUnitTyping, children,
}: ToolbarProps) {
  const { t, i18n } = useTranslation();
  const reduce = useReducedMotion();
  const [conversion, setConversion] = useState(defaultConversion);
  const [pinned, setPinned] = useState(false);
  const [anchor, setAnchor] = useState<string | null>(null);
  const [dropRegion, setDropRegion] = useState<RegionRect | null>(null);
  const [outside, setOutside] = useState(false);
  const [dragging, setDragging] = useState(false);
  const activity = !privacy && !screen?.capturePaused ? screen : null;
  const { data: apps = emptyApps, refetch } = useQuery({
    queryKey: ['island-toolbar-apps'],
    queryFn: island.toolbarApps,
    enabled: !privacy,
    gcTime: 0,
    retry: false,
  });
  useEvent('island-apps-changed', () => {
    if (!privacy) void refetch();
  });
  const visibleApps = privacy ? emptyApps : apps;
  const showWeather = weather?.temperature != null;
  const live = !!activity;
  const groups = useMemo(
    () => toolbarLayout(width, centerWidth, panels, visibleApps, showWeather, centerIsClock, active),
    [width, centerWidth, panels, visibleApps, showWeather, centerIsClock, active],
  );
  const source = active && groups.find((group) => group.items.some((entry) => entry.tool === (anchor ?? active)));
  const trigger = source && source.items.find((entry) => entry.tool === (anchor ?? active));
  const summaryHeight = active === 'screentime' && activity ? 110 : 0;
  const drop = source && trigger && panelShape
    ? toolbarDropdown(source, trigger, width, panelShape.w, panelShape.h + summaryHeight)
    : null;
  const close = useRef(onPanel);
  close.current = onPanel;
  useEffect(() => {
    if (!active) {
      setPinned(false);
      setAnchor(null);
      setDragging(false);
    } else if (!trigger) {
      close.current(null);
    }
  }, [active, trigger]);
  useEffect(() => {
    if (!active || pinned || busy || dragging || !outside) return;
    const timerId = window.setTimeout(() => close.current(null), 260);
    return () => window.clearTimeout(timerId);
  }, [active, pinned, busy, dragging, outside]);
  useEffect(() => {
    if (!active) return;
    const finish = () => setDragging(false);
    const dismiss = (event: PointerEvent) => {
      if (!pinned && event.target instanceof Element && !event.target.closest('.itb')) close.current(null);
    };
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('pointerdown', dismiss, true);
    return () => {
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('pointerdown', dismiss, true);
    };
  }, [active, pinned]);
  const showMemory = groups.some((group) => group.items.some((entry) => entry.tool === 'system'));
  const showRadios = groups.some((group) => group.items.some((entry) => entry.tool === 'wifi'));
  const { data: snapshot } = useQuery({
    queryKey: ['island-toolbar-memory'],
    queryFn: island.systemGet,
    enabled: showMemory && !system,
    refetchInterval: 10_000,
    retry: false,
  });
  const memory = system ?? snapshot;
  const percent = memory && memory.memTotalMb > 0 ? Math.max(0, Math.min(100, Math.round(memory.memPct))) : null;
  const { data: radios, refetch: refreshRadios } = useQuery({
    queryKey: ['island-toolbar-radios'],
    queryFn: async () => {
      const state = await island.controlsGet(false);
      return {
        wifi: state.wifiEnabled, connected: state.wifiConnected,
        bluetooth: state.bluetoothEnabled, paired: state.bluetoothConnectedNames.length > 0,
      };
    },
    enabled: showRadios,
    refetchInterval: 60_000,
    retry: false,
  });
  const updateRadios = () => {
    if (showRadios) void refreshRadios();
  };
  useEvent('island-wifi-changed', updateRadios);
  useEvent('island-device', updateRadios);
  const [hoverKey, setHover] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  const hoveredButton = useRef<HTMLButtonElement | null>(null);
  const clearHover = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    hoveredButton.current = null;
    setHover(null);
  };
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  useLayoutEffect(() => {
    if (hoveredButton.current && !hoveredButton.current.matches(':hover')) clearHover();
  }, [groups, privacy]);
  const hoverGroup = hoverKey && groups.find((group) => group.items.some((entry) => itemKey(entry) === hoverKey));
  const hover = hoverGroup && hoverGroup.items.find((entry) => itemKey(entry) === hoverKey);
  const tip = useMemo(() => !active && hoverGroup && hover
    ? toolbarPopover(hoverGroup, hover, width, centerWidth, hover.tool === 'screentime' && live)
    : null, [active, hoverGroup, hover, width, centerWidth, live]);
  useLayoutEffect(() => {
    const boxes = groups.map(({ x, y, width: size, height }) => ({ x, y, width: size, height }));
    if (tip) boxes.push(tip);
    if (dropRegion) boxes.push(dropRegion);
    onRegions(boxes);
  }, [groups, tip, dropRegion, onRegions]);

  const clock = formatClock(now);
  const selected = active ? anchor ?? active : null;
  const year = yearProgress(now);
  const unitText = unitSummary(conversion);
  const duration = focus ? formatPomodoroClock(focus.remainingMs, focus.mode === 'stopwatch') : '';
  const radioLabel = (name: string, enabled?: boolean, connected?: boolean) => {
    if (enabled === undefined) return name;
    return `${name} · ${t(!enabled ? 'island.ccOff' : connected ? 'island.connected' : 'island.ccNotConnected')}`;
  };
  const label = (entry: ToolbarItem) => {
    const { tool } = entry;
    switch (tool) {
      case 'app': return entry.app.name;
      case 'start': return t('islandStudio.startMenu');
      case 'search': return t('islandStudio.windowsSearch');
      case 'capture': return t('nav.capture');
      case 'shelf': return `${t('islandStudio.tray')}${shelfCount ? ` · ${shelfCount}` : ''}`;
      case 'focus': return `${t('island.focus')} ${duration}`;
      case 'clock': return clock;
      case 'calendar': return `${t('island.calendar')} · ${pendingTodos}`;
      case 'year': return `${year.year} · ${t('island.daysLeft', { count: year.totalDays - year.dayOfYear })}`;
      case 'units': return unitText;
      case 'controls': return t('island.controls');
      case 'weather': return `${weather?.displayName || t('island.weather')} · ${formatTemp(weather?.temperature, weatherUnit)}`;
      case 'wifi': return radioLabel('Wi-Fi', radios?.wifi, radios?.connected);
      case 'bluetooth': return radioLabel(t('island.ccBluetooth'), radios?.bluetooth, radios?.paired);
      case 'system': return memory && percent !== null
        ? `${t('island.sysMem')} · ${formatMemGb(memory.memUsedMb, memory.memTotalMb)}`
        : t('island.sysMem');
      default: return t(`island.${tool}`);
    }
  };
  const activate = (entry: ToolbarItem) => {
    const { tool } = entry;
    clearHover();
    if (tool === selected && !(tool === 'controls' && controlsSub !== 'main')) {
      onPanel(null);
      return;
    }
    switch (tool) {
      case 'app':
        onPanel(null);
        void island.toolbarActivate(entry.app.handle).catch(() => refetch());
        break;
      case 'start':
      case 'search':
        onPanel(null);
        void island.windowsMenu(tool === 'search').catch(() => undefined);
        break;
      case 'capture': onCapture(); break;
      case 'clock': break;
      default:
        setOutside(false);
        setAnchor(tool);
        if (tool === 'wifi' || tool === 'bluetooth') onPanel('controls', tool);
        else onPanel(tool);
    }
  };
  const content = (entry: ToolbarItem) => {
    const { tool, width: size } = entry;
    switch (tool) {
      case 'start': return <span className="itb-windows" />;
      case 'search': return <Search size={16} />;
      case 'app': return <AppGlyph app={entry.app} />;
      case 'capture': return <Scan size={16} />;
      case 'shelf': return <Layers size={16} />;
      case 'controls': return <SlidersHorizontal size={16} />;
      case 'focus': return (
        <>
          {focus?.paused ? <Pause size={15} /> : <Timer size={16} color={focus ? focusAccentColor(focus) : '#ffae45'} />}
          {size > 60 && <span>{duration || t('island.focusMode')}</span>}
        </>
      );
      case 'calendar': return <><ListChecks size={16} color="#8dcaff" />{size > 60 && <span>{pendingTodos}</span>}</>;
      case 'units': return <><Ruler size={15} color="#efd580" />{size > 60 && <span>{unitResult(conversion)} {conversion.to}</span>}</>;
      case 'year': return <><CalendarDays size={15} /><span>{year.pct.toFixed(1)}%</span></>;
      case 'weather': return weather && (
        <span className="itb-weather">
          <WeatherGlyph code={weather.weatherCode} isDay={weather.isDay} size={17} dimmed={weather.stale} />
          {formatTempFigure(weather.temperature, weatherUnit)}°
        </span>
      );
      case 'wifi': return radios?.wifi === false ? <WifiOff size={15} className="itb-dim" />
        : <Wifi size={15} strokeWidth={2.6} className={radios?.connected ? undefined : 'itb-dim'} />;
      case 'bluetooth': return radios?.bluetooth === false ? <BluetoothOff size={15} className="itb-dim" />
        : <Bluetooth size={15} strokeWidth={2.5} className={radios?.bluetooth ? 'itb-mint' : 'itb-dim'} />;
      case 'system': return (
        <span className="itb-memory">
          <MemoryStick size={15} strokeWidth={2.4} />
          <strong>{percent === null ? '—' : `${percent}%`}</strong>
          {size > 100 && memory && percent !== null && (
            <>
              <span className="itb-dim">{(memory.memUsedMb / 1024).toFixed(1)} GB</span>
              <span className="itb-meter"><i style={{ width: `${percent}%` }} /></span>
            </>
          )}
        </span>
      );
      case 'screentime':
        if (privacy) return <Shield size={16} />;
        if (!activity) return <ChartNoAxesColumn size={17} />;
        return (
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" strokeWidth="3">
            <circle cx="10" cy="10" r="8" stroke="#ffffff38" />
            <circle cx="10" cy="10" r="8" pathLength="100" stroke="#88e3c2" strokeLinecap="round"
              transform="rotate(-90 10 10)" strokeDasharray={`${Math.min(100, Math.max(0, activity.todayFocusPct))} 100`} />
          </svg>
        );
      case 'clock': return <strong>{clock}</strong>;
    }
  };

  const preview = (entry: ToolbarItem) => {
    const { tool } = entry;
    const progress = tool === 'system' ? percent : tool === 'year' ? year.pct
      : tool === 'focus' && focus ? focus.progress * 100 : null;
    const detail = () => {
      switch (tool) {
        case 'focus': return focus ? `${duration} · ${focus.label}` : t('island.stopwatchMode');
        case 'system': return memory && percent !== null ? formatMemGb(memory.memUsedMb, memory.memTotalMb) : '—';
        case 'weather': return `${weather?.displayName || ''} ${weatherConditionLabel(weather?.weatherCode, i18n.language)}`;
        case 'calendar': return `${pendingTodos} · ${formatCalendarDate(now, i18n.language)}`;
        case 'year': return t('island.daysLeft', { count: year.totalDays - year.dayOfYear });
        case 'units': return unitText;
        case 'controls': return [radioLabel('Wi-Fi', radios?.wifi, radios?.connected),
          radioLabel(t('island.ccBluetooth'), radios?.bluetooth, radios?.paired)].join('  ');
        case 'screentime': return privacy ? t('island.screenPrivacy') : screen?.capturePaused ? t('island.paused') : t('island.screentime');
        default: return label(entry);
      }
    };
    return (
      <div className="itb-peek">
        <div aria-hidden="true">{content(entry)}</div>
        <div>
          <strong>{tool === 'wifi' || tool === 'bluetooth' ? t('island.controls') : t(`island.${tool}`)}</strong>
          <span>{detail()}</span>
          {progress !== null && <div className="itb-meter"><i style={{
            width: `${Math.min(100, Math.max(0, progress))}%`,
            background: tool === 'focus' ? focusAccentColor(focus) : undefined,
          }} /></div>}
        </div>
      </div>
    );
  };

  return (
    <div className={`itb${glass ? ' is-glass' : ''}`} role="toolbar" aria-label={t('islandStudio.toolbar')}
      onMouseEnter={() => setOutside(false)}
      onMouseLeave={() => setOutside(true)}
      onPointerDown={(event) => {
        if ((event.target as Element).closest('.itb-dropdown')) setDragging(true);
      }}
      onContextMenu={(event) => { event.stopPropagation(); event.preventDefault(); }}>
      {groups.map(({ x, y, width: size, height, items }) => (
        <div className="itb-group" key={items[0]?.tool} style={{ left: x, top: y, width: size, height }}>
          {items.map((entry) => (
            <button type="button" key={itemKey(entry)}
              style={{ width: entry.width }} aria-label={label(entry)} disabled={entry.tool === 'clock'}
              className={entry.tool === selected ? 'is-selected' : undefined}
              onMouseEnter={(event) => {
                clearHover();
                if (active) return;
                hoveredButton.current = event.currentTarget;
                timer.current = window.setTimeout(() => {
                  if (hoveredButton.current?.matches(':hover')) setHover(itemKey(entry));
                }, peekDelay);
              }}
              onMouseLeave={clearHover}
              onClick={() => activate(entry)}>
              {content(entry)}
            </button>
          ))}
        </div>
      ))}
      {hover && tip && (
        <motion.div key={itemKey(hover)} className="itb-tip" role="tooltip"
          initial={reduce ? false : { opacity: 0, scale: 0.92, y: -5 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          transition={reduce ? { duration: 0 } : OPEN_SPRING}
          style={{ left: tip.x, top: tip.y, width: tip.width, height: tip.height }}>
          {hover.tool === 'screentime' && activity && tip.height === 108
            ? <RecentActivity now={now} data={activity} />
            : tip.height === 64 ? preview(hover) : <span>{label(hover)}</span>}
        </motion.div>
      )}
      <AnimatePresence>
        {drop && active && (
          <DropdownSurface key="dropdown" box={drop} onRegion={setDropRegion}>
            <section className={`itb-panel is-${active}`} aria-label={t(`island.${active}`)}>
              <header>
                <strong>{t(`island.${active}`)}</strong>
                {active === 'controls' && <span>{formatControlsDate(now, i18n.language)}</span>}
                <button type="button" aria-pressed={pinned} aria-label={t(pinned ? 'island.unpinIsland' : 'island.pinIsland')}
                  onClick={() => setPinned((value) => !value)}><Pin size={13} /></button>
                <button type="button" aria-label={t('island.close')} onClick={() => onPanel(null)}><X size={15} /></button>
              </header>
              <div className="itb-body">
                <motion.div className="isl-panel-slide" key={active} initial={reduce ? false : { opacity: 0, y: -4 }}
                  animate={{ opacity: 1, y: 0 }} transition={reduce ? { duration: 0 } : OPEN_SPRING}>
                  {active === 'units' ? (
                    <UnitPanel value={conversion} onChange={setConversion} onTyping={onUnitTyping} />
                  ) : active === 'screentime' && privacy ? (
                    <div className="itb-private"><Shield size={22} />{t('island.screenPrivacy')}</div>
                  ) : children}
                </motion.div>
              </div>
            </section>
          </DropdownSurface>
        )}
      </AnimatePresence>
    </div>
  );
});
