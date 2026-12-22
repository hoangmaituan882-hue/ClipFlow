import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import type { IslandScreenTimePayload, MediaSnapshot, WeatherSnapshot } from '@/lib/types';

import { activeFocusList, pickNextTimerColor, type QuickFocusTimer, yearProgress } from './islandData';
import {
  buildTickerSlots,
  DEFAULT_TICKER_ITEMS,
  normalizeTickerItems,
  resolveTickerSlot,
  stepTickerKey,
} from './islandTickerModel';

const fakeT = ((key: string, opts?: Record<string, unknown>) => {
  if (key === 'island.screenToday') return `专注 ${opts?.percent ?? 0}%`;
  if (key === 'island.screenPrivacyShort') return '隐私';
  return key;
}) as unknown as TFunction;

const sampleWeather: WeatherSnapshot = {
  city: {
    name: '上海',
    latitude: 31.23,
    longitude: 121.47,
    locationId: '101020100',
    countryCode: 'CN',
    timeZone: 'Asia/Shanghai',
  },
  isAuto: false,
  displayName: '上海',
  displayParent: '中国',
  timeZone: 'Asia/Shanghai',
  utcOffsetSecs: 28_800,
  fetchedAtMs: 1_000_000,
  sourceId: 'open-meteo',
  sourceName: 'Open-Meteo',
  stale: false,
  offlineError: null,
  temperature: 24,
  feelsLike: 24,
  humidity: 60,
  weatherCode: 0,
  isDay: true,
  windKmh: 8,
  windDirDeg: 90,
  windDir: 'E',
  windScale: 2,
  pressureHpa: 1013,
  visibilityKm: 10,
  uv: 5,
  summary: null,
  minuteSummary: null,
  minutes: [],
  hours: [],
  days: [
    {
      date: '2026-12-20',
      code: 0,
      nightCode: 0,
      highC: 27,
      lowC: 17,
      rainProb: 0,
      sunrise: '06:45',
      sunset: '17:02',
      uvMax: 5,
      windMaxKmh: 12,
      windDirDeg: 90,
      humidity: 60,
    },
  ],
  air: null,
  warnings: [],
};

const sampleScreen: IslandScreenTimePayload = {
  scene: 'flow',
  stage: 'flow',
  appName: 'Code',
  exeKey: 'code.exe',
  subwindowName: 'jtieban',
  domain: null,
  continuousMs: 18 * 60_000,
  driftLevel: 0,
  returnAppName: null,
  focusProgress: 0.72,
  distractBudgetLeft: 1,
  todayActiveMs: 3 * 3_600_000 + 42 * 60_000,
  todayFocusPct: 76,
  restUntilMs: 0,
  privacyShield: false,
  privacyBlur: false,
  capturePaused: false,
  triggerDriftBanner: false,
};

const sampleMedia: MediaSnapshot = {
  active: true,
  title: 'Blinding Lights',
  artist: 'The Weeknd',
  album: 'After Hours',
  appId: 'Spotify',
  playing: true,
  positionMs: 60_000,
  durationMs: 200_000,
  updatedAtMs: 1_000_000,
  canPrev: true,
  canNext: true,
  artKey: 'k1',
  hasArt: false,
};

describe('islandTickerModel & multi-timer engine', () => {
  it('supports concurrent quick timers with distinct colors and priorities', () => {
    const now = 1_000_000;
    const timers: QuickFocusTimer[] = [
      {
        id: 't-deep',
        mode: 'focus',
        totalMs: 25 * 60_000,
        endAtMs: now + 24 * 60_000 + 53_000,
        paused: false,
        remainingMs: 24 * 60_000 + 53_000,
        label: 'Deep work',
        color: '#7c84ff',
      },
      {
        id: 't-sw',
        mode: 'stopwatch',
        totalMs: 60_000,
        endAtMs: now,
        startedAtMs: now - 54_000,
        elapsedMs: 0,
        paused: false,
        remainingMs: 0,
        label: 'Stopwatch',
        color: '#4dc28a',
      },
    ];
    const list = activeFocusList([], now, timers);
    expect(list).toHaveLength(2);
    expect(list[0]?.id).toBe('t-deep');
    expect(list[0]?.color).toBe('#7c84ff');
    expect(list[1]?.id).toBe('t-sw');
    expect(list[1]?.color).toBe('#4dc28a');
    expect(list[1]?.remainingMs).toBe(54_000);
    // 新建第三个计时器自动避开已用颜色
    const nextColor = pickNextTimerColor(timers, 'focus');
    expect(nextColor).not.toBe('#7c84ff');
    expect(nextColor).not.toBe('#4dc28a');
  });

  it('defaults to timers_only when timers are running, and switches to ambient slots when mix or idle', () => {
    const now = new Date(2026, 11, 20, 16, 25, 0).getTime();
    const timers: QuickFocusTimer[] = [
      {
        id: 't1',
        mode: 'focus',
        totalMs: 25 * 60_000,
        endAtMs: now + 15 * 60_000,
        paused: false,
        remainingMs: 15 * 60_000,
        label: 'Deep work',
        color: '#7c84ff',
      },
      {
        id: 't2',
        mode: 'stopwatch',
        totalMs: 60_000,
        endAtMs: now,
        startedAtMs: now - 54_000,
        elapsedMs: 0,
        paused: false,
        remainingMs: 0,
        label: 'Stopwatch',
        color: '#4dc28a',
      },
    ];
    const focusList = activeFocusList([], now, timers);

    // 专注优先：仅循环运行中的 2 个计时器，各自保留颜色与进度条
    const focusOnly = buildTickerSlots({
      items: DEFAULT_TICKER_ITEMS,
      timersPriority: 'timers_only',
      focusList,
      now,
      lang: 'zh-CN',
      weather: sampleWeather,
      weatherUnit: 'c',
      weatherEnabled: true,
      screenTime: sampleScreen,
      screenTimeEnabled: true,
      media: sampleMedia,
      showMedia: true,
      artUrl: null,
      albumAccent: '#ff4560',
      upcoming: null,
      sysSnap: null,
      yp: yearProgress(now),
      tick: null,
      report: null,
      t: fakeT,
    });
    expect(focusOnly.map((s) => s.key)).toEqual(['timer:t1', 'timer:t2']);
    expect(focusOnly[0]?.color).toBe('#7c84ff');
    expect(focusOnly[1]?.color).toBe('#4dc28a');
    expect(focusOnly[0]?.needsSecondTick).toBe(true);

    // 混排模式：多计时器 + 时间 + 天气 + 屏幕时间 + 媒体一起循环
    const mixed = buildTickerSlots({
      items: DEFAULT_TICKER_ITEMS,
      timersPriority: 'mix',
      focusList,
      now,
      lang: 'zh-CN',
      weather: sampleWeather,
      weatherUnit: 'c',
      weatherEnabled: true,
      screenTime: sampleScreen,
      screenTimeEnabled: true,
      media: sampleMedia,
      showMedia: true,
      artUrl: null,
      albumAccent: '#ff4560',
      upcoming: null,
      sysSnap: null,
      yp: yearProgress(now),
      tick: null,
      report: null,
      t: fakeT,
    });
    expect(mixed.map((s) => s.key)).toEqual([
      'timer:t1',
      'timer:t2',
      'clock',
      'weather',
      'screentime',
      'media',
    ]);
    expect(mixed.find((s) => s.key === 'screentime')?.value).toBe('3h 42m');
    expect(mixed.find((s) => s.key === 'clock')?.needsSecondTick).toBe(false);

    // 无运行计时器时（即便 timers_only），自动恢复常态槽轮播
    const idleSlots = buildTickerSlots({
      items: DEFAULT_TICKER_ITEMS,
      timersPriority: 'timers_only',
      focusList: [],
      now,
      lang: 'zh-CN',
      weather: sampleWeather,
      weatherUnit: 'c',
      weatherEnabled: true,
      screenTime: sampleScreen,
      screenTimeEnabled: true,
      media: null,
      showMedia: true,
      artUrl: null,
      albumAccent: '#ff4560',
      upcoming: null,
      sysSnap: null,
      yp: yearProgress(now),
      tick: null,
      report: null,
      t: fakeT,
    });
    expect(idleSlots.map((s) => s.key)).toEqual(['clock', 'weather', 'screentime']);

    // 循环步进正反方向与兜底
    expect(stepTickerKey(idleSlots, 'clock', 1)).toBe('weather');
    expect(stepTickerKey(idleSlots, 'clock', -1)).toBe('screentime');
    expect(resolveTickerSlot(idleSlots, 'deleted-timer').slot.key).toBe('clock');
    expect(normalizeTickerItems(['bad', 'weather', 'weather', 'clock'])).toEqual(['weather', 'clock']);
  });

  it('maps system, year, and input slots to their own distinct peekKind', () => {
    const now = new Date(2026, 11, 20, 16, 25, 0).getTime();
    const slots = buildTickerSlots({
      items: ['clock', 'weather', 'system', 'year', 'input'],
      timersPriority: 'mix',
      focusList: [],
      now,
      lang: 'zh-CN',
      weather: sampleWeather,
      weatherUnit: 'c',
      weatherEnabled: true,
      screenTime: null,
      screenTimeEnabled: false,
      media: null,
      showMedia: false,
      artUrl: null,
      albumAccent: '#ff4560',
      upcoming: null,
      sysSnap: {
        cpuPct: 24,
        memPct: 58,
        memUsedMb: 9000,
        memTotalMb: 16000,
        hasBattery: true,
        batteryPct: 86,
        charging: false,
        uptimeSecs: 3600,
        volume: 0.5,
        muted: false,
        netDownBps: 0,
        netUpBps: 0,
        micMuted: false,
        keepAwake: false,
      },
      yp: yearProgress(now),
      tick: null,
      report: null,
      t: fakeT,
    });
    expect(slots.map((s) => [s.key, s.peekKind])).toEqual([
      ['clock', 'clock'],
      ['weather', 'weather'],
      ['system', 'system'],
      ['year', 'year'],
      ['input', 'input'],
    ]);
  });
});
