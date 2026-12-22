// 灵动岛「开发者实验室」调试页：
// 由「设置 → 开发者设置 → 灵动岛开发者实验室」总开关控制显隐；
// 集中承载实验性新功能开关（支持独立打开 / 关闭 / 一键取消还原）、
// 全部 13 种收起态（collapsed）与悬停态（peek）实时总览浏览，以及真机灵动岛快捷调试台。

import '@/views/island/island.css';
import '@/views/island/living-icons.css';

import {
  Activity,
  BellRing,
  ChevronLeft,
  ChevronRight,
  Eye,
  FlaskConical,
  HeartPulse,
  Hourglass,
  Maximize2,
  Minimize2,
  RotateCcw,
  Sparkles,
  Timer,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { broadcast, type EventMap } from '@/lib/events';
import type {
  InputStatsTick,
  IslandScreenTimePayload,
  IslandSystemSnapshot,
  MediaSnapshot,
  Settings,
  WeatherSnapshot,
} from '@/lib/types';
import { Button, Segmented, Switch } from '@/ui/controls';
import {
  yearProgress,
  type FocusState,
  type IslandEvent,
  type RecordingState,
} from '@/views/island/islandData';
import {
  CalendarGlyph,
  CompactRow,
  LivingCoffeeGlyph,
  PeekCard,
  type CompactKind,
} from '@/views/island/IslandWidgets';
import { WeatherGlyph } from '@/views/island/WeatherGlyph';

const DEV_TAB_STORAGE_KEY = 'clipflow:island-studio-dev-tab';

export function requestIslandDeveloperTab() {
  try {
    window.sessionStorage.setItem(DEV_TAB_STORAGE_KEY, '1');
  } catch {
    // ignore storage errors
  }
  window.dispatchEvent(new CustomEvent('clipflow:island-studio-developer'));
}

export function consumeIslandDeveloperTab(): boolean {
  try {
    if (window.sessionStorage.getItem(DEV_TAB_STORAGE_KEY) === '1') {
      window.sessionStorage.removeItem(DEV_TAB_STORAGE_KEY);
      return true;
    }
  } catch {
    // ignore storage errors
  }
  return false;
}

type DevAction = EventMap['island-dev-action'];
type GalleryViewMode = 'both' | 'collapsed' | 'peek';

const GALLERY_STATES: readonly { kind: CompactKind; labelKey: string }[] = [
  { kind: 'clock', labelKey: 'islandStudio.dev.stateClock' },
  { kind: 'weather', labelKey: 'islandStudio.dev.stateWeather' },
  { kind: 'focus', labelKey: 'islandStudio.dev.stateFocus' },
  { kind: 'screentime', labelKey: 'islandStudio.dev.stateScreentime' },
  { kind: 'media', labelKey: 'islandStudio.dev.stateMedia' },
  { kind: 'calendar', labelKey: 'islandStudio.dev.stateCalendar' },
  { kind: 'system', labelKey: 'islandStudio.dev.stateSystem' },
  { kind: 'year', labelKey: 'islandStudio.dev.stateYear' },
  { kind: 'input', labelKey: 'islandStudio.dev.stateInput' },
  { kind: 'recording', labelKey: 'islandStudio.dev.stateRecording' },
  { kind: 'task', labelKey: 'islandStudio.dev.stateTask' },
  { kind: 'mic', labelKey: 'islandStudio.dev.stateMic' },
  { kind: 'awake', labelKey: 'islandStudio.dev.stateAwake' },
] as const;

function PreviewRing({ color, progress }: { color: string; progress: number }) {
  const size = 18;
  const stroke = 2.2;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  return (
    <svg
      className="isl-liv-ring"
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
      style={{ transform: 'rotate(-90deg)' }}
    >
      <circle cx={size / 2} cy={size / 2} r={r} stroke="rgba(255,255,255,0.16)" strokeWidth={stroke} fill="none" />
      <circle
        className="isl-liv-ring__arc"
        cx={size / 2}
        cy={size / 2}
        r={r}
        stroke={color}
        strokeWidth={stroke}
        fill="none"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - progress)}
      />
    </svg>
  );
}

export function IslandDeveloperPane({
  settings,
  set,
  onCloseDeveloperMode,
}: {
  settings: Settings;
  set: (mutate: (draft: Settings) => void) => void;
  onCloseDeveloperMode: () => void;
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language || 'zh-CN';
  const livingIcons = Boolean(settings.island.livingIcons);
  const weatherUnit = settings.island.weatherUnit === 'f' ? 'f' : 'c';
  const [previewCompareStatic, setPreviewCompareStatic] = useState(false);
  const [galleryMode, setGalleryMode] = useState<GalleryViewMode>('both');
  const [sampleMediaPlaying, setSampleMediaPlaying] = useState(true);
  const [sampleFocusPaused, setSampleFocusPaused] = useState(false);
  const [sentHint, setSentHint] = useState<string | null>(null);
  const hintTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (hintTimerRef.current !== null) window.clearTimeout(hintTimerRef.current);
    },
    [],
  );

  const now = useMemo(() => Date.now(), []);

  const samples = useMemo(() => {
    const recording: RecordingState = { active: true, elapsedMs: 92_000, frames: 2760 };
    const media: MediaSnapshot = {
      active: true,
      title: 'Blinding Lights',
      artist: 'The Weeknd',
      album: 'After Hours',
      appId: 'Spotify',
      playing: sampleMediaPlaying,
      positionMs: 74_000,
      durationMs: 200_000,
      updatedAtMs: now,
      canPrev: true,
      canNext: true,
      artKey: 'dev-sample',
      hasArt: false,
    };
    const focus: FocusState = {
      id: 'dev-sample-focus',
      label: 'Deep Work',
      remainingMs: 18 * 60_000 + 42_000,
      totalMs: 25 * 60_000,
      progress: 0.25,
      mode: 'focus',
      paused: sampleFocusPaused,
      color: '#7c84ff',
      source: 'quick',
      trigger: null,
    };
    const screenTime: IslandScreenTimePayload = {
      scene: 'flow',
      stage: 'flow',
      appName: 'VS Code',
      exeKey: 'code.exe',
      subwindowName: 'ClipFlow',
      domain: null,
      continuousMs: 28 * 60_000,
      driftLevel: 0,
      returnAppName: null,
      focusProgress: 0.74,
      distractBudgetLeft: 1,
      todayActiveMs: 3 * 3_600_000 + 42 * 60_000,
      todayFocusPct: 76,
      restUntilMs: 0,
      privacyShield: false,
      privacyBlur: false,
      capturePaused: false,
      triggerDriftBanner: false,
    };
    const upcoming: IslandEvent = {
      id: 'dev-sample-cal',
      noteId: 'n1',
      title: lang.startsWith('zh') ? '产品设计评审' : 'Design Review',
      startMs: now + 12 * 60_000,
      endMs: now + 72 * 60_000,
      armedAtMs: now - 48 * 60_000,
      kind: 'clock',
      color: '#30d158',
      done: false,
    };
    const weather: WeatherSnapshot = {
      city: {
        name: lang.startsWith('zh') ? '上海' : 'Shanghai',
        latitude: 31.23,
        longitude: 121.47,
        locationId: '101020100',
        countryCode: 'CN',
        timeZone: 'Asia/Shanghai',
      },
      isAuto: false,
      displayName: lang.startsWith('zh') ? '上海' : 'Shanghai',
      displayParent: '',
      timeZone: 'Asia/Shanghai',
      utcOffsetSecs: 28_800,
      fetchedAtMs: now,
      sourceId: 'open-meteo',
      sourceName: 'Open-Meteo',
      stale: false,
      offlineError: null,
      temperature: 24,
      feelsLike: 24,
      humidity: 55,
      weatherCode: 2,
      isDay: true,
      windKmh: 10,
      windDirDeg: 90,
      windDir: 'E',
      windScale: 2,
      pressureHpa: 1014,
      visibilityKm: 10,
      uv: 4,
      summary: null,
      minuteSummary: null,
      minutes: [],
      hours: [],
      days: [
        {
          date: new Date(now).toISOString().slice(0, 10),
          code: 2,
          nightCode: 2,
          highC: 27,
          lowC: 18,
          rainProb: 10,
          sunrise: '06:30',
          sunset: '17:10',
          uvMax: 5,
          windMaxKmh: 14,
          windDirDeg: 90,
          humidity: 55,
        },
      ],
      air: null,
      warnings: [],
    };
    const sysSnap: IslandSystemSnapshot = {
      cpuPct: 24,
      memPct: 58,
      memUsedMb: 9280,
      memTotalMb: 16384,
      hasBattery: true,
      batteryPct: 86,
      charging: false,
      uptimeSecs: 14_400,
      volume: 0.65,
      muted: false,
      netDownBps: 0,
      netUpBps: 0,
      micMuted: true,
      keepAwake: true,
    };
    const yp = yearProgress(now);
    const inputTick: InputStatsTick = {
      enabled: true,
      todayKeystrokes: 8420,
      todayMouseMeters: 1420,
      recentKeys: ['⌘', 'K'],
    };
    const taskProgress = {
      label: lang.startsWith('zh') ? '本地 OCR 索引补录' : 'OCR Backfill',
      pct: 68,
    };
    return { recording, media, focus, screenTime, upcoming, weather, sysSnap, yp, inputTick, taskProgress };
  }, [lang, now, sampleFocusPaused, sampleMediaPlaying]);

  const activeFlagCount = livingIcons ? 1 : 0;

  const cancelAllExperiments = () => {
    set((d) => {
      d.island.livingIcons = false;
    });
  };

  const sendAction = (action: DevAction, label: string) => {
    void broadcast('island-dev-action', action).catch(() => undefined);
    setSentHint(label);
    if (hintTimerRef.current !== null) window.clearTimeout(hintTimerRef.current);
    hintTimerRef.current = window.setTimeout(() => {
      hintTimerRef.current = null;
      setSentHint(null);
    }, 2200);
  };

  const previewLivingActive = livingIcons && !previewCompareStatic;

  return (
    <div className="ist-dev">
      {/* 顶部实验室状态条：随时取消全部实验或关闭开发者页 */}
      <section className="ist-card ist-dev__banner">
        <div className="ist-dev__banner-l">
          <span className="ist-dev__badge-ico" aria-hidden="true">
            <FlaskConical size={16} strokeWidth={2} />
          </span>
          <div className="ist-dev__banner-txt">
            <strong>{t('islandStudio.dev.title')}</strong>
            <span>{t('islandStudio.dev.subtitle')}</span>
          </div>
        </div>
        <div className="ist-dev__banner-acts">
          <span className={`ist-dev__pill${activeFlagCount > 0 ? ' is-on' : ''}`}>
            {activeFlagCount > 0
              ? t('islandStudio.dev.activeCount', { count: activeFlagCount })
              : t('islandStudio.dev.allDefault')}
          </span>
          <Button
            size="sm"
            variant="ghost"
            icon={RotateCcw}
            disabled={activeFlagCount === 0}
            onClick={cancelAllExperiments}
          >
            {t('islandStudio.dev.cancelAll')}
          </Button>
          <Button size="sm" variant="secondary" icon={X} onClick={onCloseDeveloperMode}>
            {t('islandStudio.dev.closeMode')}
          </Button>
        </div>
      </section>

      {/* 分区 1：实验性新功能开关 */}
      <section className="ist-card">
        <div className="ist-card__head">
          <div>
            <h2 className="ist-card__title">{t('islandStudio.dev.flagsTitle')}</h2>
            <p className="ist-card__sub">{t('islandStudio.dev.flagsDesc')}</p>
          </div>
        </div>

        <div className="ist-dev__flag-card">
          <div className="ist-dev__flag-head">
            <div className="ist-live-row__txt">
              <strong>{t('islandStudio.dev.livingIcons')}</strong>
              <span>{t('islandStudio.dev.livingIconsDesc')}</span>
            </div>
            <div className="ist-dev__flag-ctrls">
              {livingIcons && (
                <button
                  type="button"
                  className="ist-reset-link"
                  onClick={() => set((d) => void (d.island.livingIcons = false))}
                >
                  {t('islandStudio.dev.resetFlag')}
                </button>
              )}
              <Switch
                checked={livingIcons}
                onChange={(v) => {
                  setPreviewCompareStatic(false);
                  set((d) => void (d.island.livingIcons = v));
                }}
                label={t('islandStudio.dev.livingIcons')}
              />
            </div>
          </div>

          {/* 活图标实时对比条：深黑岛体质感下直接对比「微动中」与「静态」 */}
          <div className="ist-dev__showcase-wrap">
            <div className="ist-dev__showcase-bar">
              <span>{t('islandStudio.dev.livingIconsPreview')}</span>
              {livingIcons && (
                <button
                  type="button"
                  className={`ist-dev__cmp-btn${previewCompareStatic ? ' is-static' : ''}`}
                  onClick={() => setPreviewCompareStatic((v) => !v)}
                >
                  {previewCompareStatic ? t('islandStudio.dev.livingPreviewOff') : t('islandStudio.dev.livingPreviewOn')}
                </button>
              )}
            </div>
            <div className={`ist-dev__showcase${previewLivingActive ? ' is-living-icons' : ''}`}>
              <div className="ist-dev__ico-cell">
                <span className="ist-dev__ico-box">
                  <WeatherGlyph code={0} isDay size={20} />
                </span>
                <em>{t('islandStudio.dev.livingSunny')}</em>
              </div>
              <div className="ist-dev__ico-cell">
                <span className="ist-dev__ico-box">
                  <WeatherGlyph code={2} isDay size={20} />
                </span>
                <em>{t('islandStudio.dev.livingCloudy')}</em>
              </div>
              <div className="ist-dev__ico-cell">
                <span className="ist-dev__ico-box">
                  <WeatherGlyph code={63} isDay size={20} />
                </span>
                <em>{t('islandStudio.dev.livingRain')}</em>
              </div>
              <div className="ist-dev__ico-cell">
                <span className="ist-dev__ico-box">
                  <WeatherGlyph code={73} isDay size={20} />
                </span>
                <em>{t('islandStudio.dev.livingSnow')}</em>
              </div>
              <div className="ist-dev__ico-cell">
                <span className="ist-dev__ico-box">
                  <WeatherGlyph code={95} isDay size={20} />
                </span>
                <em>{t('islandStudio.dev.livingThunder')}</em>
              </div>
              <div className="ist-dev__ico-cell">
                <span className="ist-dev__ico-box" style={{ color: '#ff9f0a' }}>
                  <LivingCoffeeGlyph size={17} color="#ff9f0a" />
                </span>
                <em>{t('islandStudio.dev.livingCoffee')}</em>
              </div>
              <div className="ist-dev__ico-cell">
                <span className="ist-dev__ico-box">
                  <PreviewRing color="#7c84ff" progress={0.68} />
                </span>
                <em>{t('islandStudio.dev.livingFocus')}</em>
              </div>
              <div className="ist-dev__ico-cell">
                <span className="ist-dev__ico-box" style={{ color: '#38bdf8' }}>
                  <Activity size={17} strokeWidth={2.2} className="isl-liv-pulse" />
                </span>
                <em>{t('islandStudio.dev.livingSystem')}</em>
              </div>
              <div className="ist-dev__ico-cell">
                <span className="ist-dev__ico-box" style={{ color: '#14d4c8' }}>
                  <Hourglass size={16} strokeWidth={2.2} className="isl-liv-hourglass" />
                </span>
                <em>{t('islandStudio.dev.livingScreen')}</em>
              </div>
              <div className="ist-dev__ico-cell">
                <span className="ist-dev__ico-box">
                  <CalendarGlyph color="rgba(255,255,255,0.78)" />
                </span>
                <em>{t('islandStudio.dev.livingClock')}</em>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 分区 2：全部 13 种收起态（collapsed）与悬停态（peek）真实组件总览 */}
      <section className="ist-card">
        <div className="ist-card__head">
          <div>
            <h2 className="ist-card__title">
              {t('islandStudio.dev.galleryTitle')} · {GALLERY_STATES.length}
            </h2>
            <p className="ist-card__sub">{t('islandStudio.dev.galleryDesc')}</p>
          </div>
          <Segmented<GalleryViewMode>
            value={galleryMode}
            onChange={setGalleryMode}
            options={[
              { value: 'both', label: t('islandStudio.dev.galleryBoth') },
              { value: 'collapsed', label: t('islandStudio.dev.galleryCollapsed') },
              { value: 'peek', label: t('islandStudio.dev.galleryPeek') },
            ]}
          />
        </div>

        <div className={`ist-dev__gallery is-${galleryMode}${livingIcons ? ' is-living-icons' : ''}`}>
          {GALLERY_STATES.map(({ kind, labelKey }) => (
            <div key={kind} className="ist-dev__state-card">
              <div className="ist-dev__state-head">
                <strong>{t(labelKey)}</strong>
                <code>{kind}</code>
              </div>

              <div className="ist-dev__state-stage">
                {(galleryMode === 'both' || galleryMode === 'collapsed') && (
                  <div className="ist-dev__state-slot">
                    {galleryMode === 'both' && <span className="ist-dev__slot-tag">{t('islandStudio.dev.labelCollapsed')}</span>}
                    <div className="ist-dev__mock-pill is-compact">
                      <CompactRow
                        kind={kind}
                        recording={samples.recording}
                        media={samples.media}
                        artUrl={null}
                        accentColor="#ff4560"
                        focus={samples.focus}
                        screenTime={samples.screenTime}
                        upcoming={samples.upcoming}
                        keepAwake
                        micMuted
                        taskProgress={samples.taskProgress}
                        weather={samples.weather}
                        weatherUnit={weatherUnit}
                        weatherCompact={false}
                        sysSnap={samples.sysSnap}
                        yp={samples.yp}
                        inputTick={samples.inputTick}
                        inputReport={null}
                        heroManaged={false}
                        now={now}
                      />
                    </div>
                  </div>
                )}

                {(galleryMode === 'both' || galleryMode === 'peek') && (
                  <div className="ist-dev__state-slot">
                    {galleryMode === 'both' && <span className="ist-dev__slot-tag">{t('islandStudio.dev.labelPeek')}</span>}
                    <div className="ist-dev__mock-pill is-peek">
                      <PeekCard
                        kind={kind}
                        recording={samples.recording}
                        media={samples.media}
                        artUrl={null}
                        accentColor="#ff4560"
                        focus={samples.focus}
                        screenTime={samples.screenTime}
                        upcoming={samples.upcoming}
                        keepAwake
                        micMuted
                        taskProgress={samples.taskProgress}
                        weather={samples.weather}
                        weatherUnit={weatherUnit}
                        weatherCompact={false}
                        sysSnap={samples.sysSnap}
                        yp={samples.yp}
                        inputTick={samples.inputTick}
                        inputReport={null}
                        heroManaged={false}
                        now={now}
                        lang={lang}
                        onMediaControl={(act) => {
                          if (act === 'toggle') setSampleMediaPlaying((v) => !v);
                        }}
                        onToggleFocus={() => setSampleFocusPaused((v) => !v)}
                        onQuickCapture={() => undefined}
                        onOpenAsk={() => sendAction({ kind: 'trigger-ask' }, t('islandStudio.dev.testAsk'))}
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* 分区 3：灵动岛真机快捷调试台 */}
      <section className="ist-card">
        <div className="ist-card__head">
          <div>
            <h2 className="ist-card__title">{t('islandStudio.dev.playgroundTitle')}</h2>
            <p className="ist-card__sub">{t('islandStudio.dev.playgroundDesc')}</p>
          </div>
          {sentHint && (
            <span className="ist-dev__sent">
              {t('islandStudio.dev.sentHint', { label: sentHint })}
            </span>
          )}
        </div>

        <div className="ist-dev__play-grid">
          <button
            type="button"
            className="ist-dev__play-btn"
            onClick={() => sendAction({ kind: 'step-slot', step: -1 }, t('islandStudio.dev.stepPrev'))}
          >
            <ChevronLeft size={14} strokeWidth={2.1} />
            <span>{t('islandStudio.dev.stepPrev')}</span>
          </button>
          <button
            type="button"
            className="ist-dev__play-btn"
            onClick={() => sendAction({ kind: 'step-slot', step: 1 }, t('islandStudio.dev.stepNext'))}
          >
            <ChevronRight size={14} strokeWidth={2.1} />
            <span>{t('islandStudio.dev.stepNext')}</span>
          </button>
          <button
            type="button"
            className="ist-dev__play-btn"
            onClick={() => sendAction({ kind: 'toggle-demo-timers' }, t('islandStudio.dev.demoTimers'))}
          >
            <Timer size={14} strokeWidth={2.1} />
            <span>{t('islandStudio.dev.demoTimers')}</span>
          </button>
          <button
            type="button"
            className="ist-dev__play-btn"
            onClick={() => sendAction({ kind: 'trigger-ask' }, t('islandStudio.dev.testAsk'))}
          >
            <Sparkles size={14} strokeWidth={2.1} />
            <span>{t('islandStudio.dev.testAsk')}</span>
          </button>
          <button
            type="button"
            className="ist-dev__play-btn"
            onClick={() => sendAction({ kind: 'trigger-banner', variant: 'notice' }, t('islandStudio.dev.testNotice'))}
          >
            <BellRing size={14} strokeWidth={2.1} />
            <span>{t('islandStudio.dev.testNotice')}</span>
          </button>
          <button
            type="button"
            className="ist-dev__play-btn"
            onClick={() => sendAction({ kind: 'trigger-banner', variant: 'health' }, t('islandStudio.dev.testHealth'))}
          >
            <HeartPulse size={14} strokeWidth={2.1} />
            <span>{t('islandStudio.dev.testHealth')}</span>
          </button>
          <button
            type="button"
            className="ist-dev__play-btn"
            onClick={() => sendAction({ kind: 'force-mode', mode: 'collapsed' }, t('islandStudio.dev.forceCollapsed'))}
          >
            <Minimize2 size={14} strokeWidth={2.1} />
            <span>{t('islandStudio.dev.forceCollapsed')}</span>
          </button>
          <button
            type="button"
            className="ist-dev__play-btn"
            onClick={() => sendAction({ kind: 'force-mode', mode: 'peek' }, t('islandStudio.dev.forcePeek'))}
          >
            <Eye size={14} strokeWidth={2.1} />
            <span>{t('islandStudio.dev.forcePeek')}</span>
          </button>
          <button
            type="button"
            className="ist-dev__play-btn"
            onClick={() => sendAction({ kind: 'force-mode', mode: 'expanded' }, t('islandStudio.dev.forceExpanded'))}
          >
            <Maximize2 size={14} strokeWidth={2.1} />
            <span>{t('islandStudio.dev.forceExpanded')}</span>
          </button>
        </div>
      </section>
    </div>
  );
}
