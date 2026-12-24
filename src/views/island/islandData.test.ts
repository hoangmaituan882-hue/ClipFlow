import { createInstance } from 'i18next';
import { describe, expect, it } from 'vitest';

import zhCN from '@/i18n/zh-CN';
import type { IslandScreenTimePayload, MediaSnapshot, NoteItem, NoteTrigger, WeatherSnapshot } from '@/lib/types';

import { extractNoteTodos } from './islandTodoModel';

import {
  activeFocus,
  activeLyricIndex,
  adaptiveLyricPillWidth,
  clampPanelSize,
  compactCount,
  computeAdaptiveScale,
  countPendingNoteTodos,
  equalizerHeights,
  evalQuickMath,
  eventCountdown,
  extrapolatePositionMs,
  focusAccentColor,
  formatMediaRemaining,
  formatMediaTime,
  formatMemGb,
  formatNetSpeed,
  formatOrbitCountdown,
  formatPomodoroClock,
  formatSpan,
  formatTimer,
  formatUptime,
  friendlyAppName,
  heatColor,
  hourlyBars,
  ISLAND_COLORS,
  isoWeek,
  monthCells,
  nextEvent,
  quickTimerToFocus,
  recentInputBars,
  resolveScreenTimeVisual,
  screenTimeCaption,
  shouldYieldWheel,
  selectActivities,
  toggleNoteTodoLine,
  triggersToEvents,
  yearProgress,
} from './islandData';
import { clipToWindow, islandBubbleBoxes, islandPillBox, nextRegion } from './regionSender';
import {
  aqiMeta,
  buildWeatherSummary,
  computeRainOutlook,
  formatTemp,
  formatTempRange,
  kmhToBeaufort,
  pickHourlyStrip,
  weatherConditionLabel,
  weatherHeroTheme,
  windDirectionArrow,
} from './weatherUtils';

function trig(over: Partial<NoteTrigger>): NoteTrigger {
  return {
    id: 't1',
    noteId: 'n1',
    tokenKey: 'clock:@15:30#0',
    rawToken: '@15:30',
    linePreview: '开会',
    kind: 'clock',
    fireAtMs: null,
    durationMs: null,
    remainingMs: null,
    paused: false,
    appKey: null,
    appLabel: null,
    appArmedAfterLeave: false,
    status: 'armed',
    firedAtMs: null,
    updatedAt: 0,
    ...over,
  };
}

describe('islandData', () => {
  it('turns clock and countdown triggers into sorted events and skips app triggers', () => {
    const base = new Date(2026, 1, 9, 12, 0).getTime();
    const events = triggersToEvents([
      trig({ id: 'c', kind: 'clock', fireAtMs: base + 3_600_000 }),
      trig({ id: 'p', kind: 'pomodoro', fireAtMs: base + 1_500_000, durationMs: 1_500_000 }),
      trig({ id: 'a', kind: 'app', appKey: 'wechat' }),
      trig({ id: 'd', kind: 'clock', fireAtMs: base, status: 'dismissed' }),
    ]);
    expect(events.map((e) => e.id)).toEqual(['p', 'c']);
    expect(events[0]!.startMs).toBe(base);
    expect(events[0]!.endMs).toBe(base + 1_500_000);
  });

  it('picks the next unfinished event of today', () => {
    const now = new Date(2026, 1, 9, 12, 0).getTime();
    const events = triggersToEvents([
      trig({ id: 'past', fireAtMs: now - 3_600_000 }),
      trig({ id: 'soon', fireAtMs: now + 360_000 }),
      trig({ id: 'tomorrow', fireAtMs: now + 86_400_000 }),
    ]);
    expect(nextEvent(events, now)?.id).toBe('soon');
  });

  it('formats spans and timers like the reference', () => {
    expect(formatSpan(6 * 60_000)).toBe('6m');
    expect(formatSpan(90 * 60_000)).toBe('1h 30m');
    expect(formatSpan(120 * 60_000)).toBe('2h');
    expect(formatTimer(20 * 60_000)).toBe('00:20:00');
    expect(compactCount(12_345)).toBe('12.3k');
    expect(compactCount(980)).toBe('980');
  });

  it('prefers a running focus timer over a paused one', () => {
    const now = 1_000_000;
    const focus = activeFocus(
      [
        trig({ id: 'paused', kind: 'countdown', paused: true, remainingMs: 60_000, durationMs: 600_000 }),
        trig({ id: 'run', kind: 'pomodoro', fireAtMs: now + 300_000, durationMs: 1_500_000 }),
      ],
      now,
    );
    expect(focus?.trigger?.id).toBe('run');
    expect(focus?.progress).toBeCloseTo(0.8, 5);
  });

  it('merges island quick focus timers and formats system metrics', () => {
    const now = 2_000_000;
    const quick = activeFocus([], now, {
      totalMs: 1_500_000,
      endAtMs: now + 750_000,
      paused: false,
      remainingMs: 750_000,
      label: '25m',
    });
    expect(quick?.source).toBe('quick');
    expect(quick?.progress).toBeCloseTo(0.5, 5);
    expect(formatUptime(12_240)).toBe('3h 24m');
    expect(formatUptime(90_000)).toBe('1d 1h');
    expect(formatMemGb(14_540, 32_768)).toBe('14.2 / 32 GB');
  });

  it('locates active synced lyric lines with slight lookahead', () => {
    const lines = [
      { timeMs: 10_000, text: 'line 1' },
      { timeMs: 15_000, text: 'line 2' },
      { timeMs: 22_000, text: 'line 3' },
    ];
    expect(activeLyricIndex([], 5_000)).toBe(-1);
    expect(activeLyricIndex(lines, 1_000)).toBe(0);
    expect(activeLyricIndex(lines, 14_850)).toBe(1);
    expect(activeLyricIndex(lines, 25_000)).toBe(2);
  });

  it('extracts and toggles checkbox todos from active sticky notes', () => {
    const note: NoteItem = {
      revision: 1,
      id: 'n1',
      title: 'Today',
      body: 'Header\n- [ ] Write specs @14:30\n- [x] Ship build\n- [ ] Buy coffee',
      color: 'butter',
      font: 'system',
      status: 'active',
      sortOrder: 0,
      pinned: false,
      createdAt: 0,
      updatedAt: 0,
      archivedAt: null,
    };
    const todos = extractNoteTodos([note]);
    expect(todos).toHaveLength(3);
    expect(todos[0]!.done).toBe(false);
    expect(todos[0]!.timeHint).toBe('14:30');
    expect(todos[2]!.done).toBe(true);

    const toggled = toggleNoteTodoLine(note.body, 1);
    expect(toggled).toContain('- [x] Write specs @14:30');
    expect(toggleNoteTodoLine(toggled, 1)).toContain('- [ ] Write specs @14:30');
    expect(countPendingNoteTodos([note])).toBe(2);
  });

  it('countPendingNoteTodos matches extractNoteTodos pending count across non-active, blank, and >12 items', () => {
    const baseNote = (id: string, status: NoteItem['status'], body: string): NoteItem => ({
      revision: 1,
      id,
      title: id,
      body,
      color: 'butter',
      font: 'system',
      status,
      sortOrder: 0,
      pinned: false,
      createdAt: 0,
      updatedAt: 0,
      archivedAt: null,
    });
    const archived = baseNote('arch', 'archived', '- [ ] Ignored archived\n- [ ] Also ignored');
    const mixed = baseNote(
      'mix',
      'active',
      '- [x] Done 1\r\n- [X] Done 2\n- [✓] Done 3\n- [ ]   \n- [ ] Real 1\n[ ] Real 2\n* [ ] Real 3',
    );
    expect(countPendingNoteTodos([archived, mixed])).toBe(
      extractNoteTodos([archived, mixed]).filter((i) => !i.done).length,
    );
    expect(countPendingNoteTodos([archived, mixed])).toBe(3);

    const manyPending = baseNote(
      'many',
      'active',
      Array.from({ length: 15 }, (_, i) => `- [ ] Task ${i + 1}`).join('\n'),
    );
    expect(countPendingNoteTodos([manyPending])).toBe(12);
    expect(countPendingNoteTodos([manyPending])).toBe(
      extractNoteTodos([manyPending]).filter((i) => !i.done).length,
    );
  });

  it('evaluates safe offline quick-math, bases, functions, and unit conversions without eval', () => {
    expect(evalQuickMath('(1250 + 750) × 12 =')?.formatted).toBe('24,000');
    expect(evalQuickMath('15% * 200')?.value).toBe(30);
    expect(evalQuickMath('25% of 480')?.value).toBe(120);
    expect(evalQuickMath('2^10=')?.formatted).toBe('1,024');
    expect(evalQuickMath('sqrt(144) + 8')?.value).toBe(20);
    expect(evalQuickMath('0xff')?.value).toBe(255);
    expect(evalQuickMath('0b101010')?.value).toBe(42);
    expect(evalQuickMath('512 mb to gb')?.formatted).toBe('0.5 GB');
    expect(evalQuickMath('2.5 h 转 min')?.formatted).toBe('150 min');
    expect(evalQuickMath('72 f to c')?.formatted).toBe('22.22 °C');
    expect(evalQuickMath('100 km to mi')?.formatted).toBe('62.1371 mi');
    expect(evalQuickMath('100 km to kg')).toBeNull();
    expect(evalQuickMath('10 / 0 =')).toBeNull();
    expect(evalQuickMath('12345')).toBeNull();
    expect(evalQuickMath('Plan a weekend in Bandung')).toBeNull();
  });

  it('builds live 7-slot Bento input rhythm bars from hourly timeline', () => {
    const empty = recentInputBars(undefined, new Date(2026, 11, 9, 15, 0).getTime(), 7);
    expect(empty).toHaveLength(7);
    expect(empty.every((v) => v === 0.14)).toBe(true);

    const bars = recentInputBars(
      [
        { id: '12', label: '12', keystrokes: 100, mouseMeters: 0, clicks: 0, activeSecs: 0, topAppName: '' },
        { id: '15', label: '15', keystrokes: 400, mouseMeters: 0, clicks: 0, activeSecs: 0, topAppName: '' },
      ],
      new Date(2026, 11, 9, 15, 30).getTime(),
      7,
    );
    expect(bars).toHaveLength(7);
    expect(bars[6]).toBe(1);
    expect(bars[3]).toBe(0.25);
  });

  it('computes adaptive screen scale, lyric pill width, and clamped manual resize deltas', () => {
    expect(computeAdaptiveScale('auto', 1366)).toBe(0.92);
    expect(computeAdaptiveScale('auto', 1920)).toBe(1.0);
    expect(computeAdaptiveScale('auto', 3840)).toBe(1.15);
    expect(computeAdaptiveScale('compact', 3840)).toBe(0.9);
    expect(computeAdaptiveScale('large', 1366)).toBe(1.14);

    const shortW = adaptiveLyricPillWidth('Hello', 1);
    const longW = adaptiveLyricPillWidth('雨到了這裡纏成線 纏著我們流連人世間', 1);
    expect(shortW).toBeGreaterThanOrEqual(248);
    expect(longW).toBeGreaterThan(shortW);
    expect(longW).toBeLessThanOrEqual(420);

    // 接近默认值 ±8px 磁吸回 0
    expect(clampPanelSize(420, 200, { dw: 6, dh: -5 })).toEqual({
      w: 420,
      h: 200,
      dw: 0,
      dh: 0,
      isCustom: false,
    });
    // 超出边界时安全钳位
    const wide = clampPanelSize(420, 200, { dw: 999, dh: 999 }, 820, 440);
    expect(wide.w).toBe(820);
    expect(wide.h).toBe(440);
    expect(wide.isCustom).toBe(true);
  });

  it('computes year progress and ISO weeks', () => {
    const dec9 = new Date(2026, 11, 9, 12, 0).getTime();
    const yp = yearProgress(dec9);
    expect(yp.year).toBe(2026);
    expect(yp.dayOfYear).toBe(343);
    expect(yp.isoWeek).toBe(50);
    expect(yp.pct).toBeGreaterThan(93);
    expect(isoWeek(new Date(2026, 0, 1).getTime())).toBe(1);
  });

  it('builds Monday-first month cells with leading blanks', () => {
    // 2026-02-01 是周日：周一开头时前面空 6 格
    const cells = monthCells(2026, 1, true);
    expect(cells.slice(0, 6).every((c) => c === null)).toBe(true);
    expect(cells.length).toBe(6 + 28);
  });

  it('normalises hourly keystroke bars', () => {
    const bars = hourlyBars([
      { id: '09', label: '09', keystrokes: 50, mouseMeters: 0, clicks: 0, activeSecs: 0, topAppName: '' },
      { id: '14', label: '14', keystrokes: 200, mouseMeters: 0, clicks: 0, activeSecs: 0, topAppName: '' },
    ]);
    expect(bars).toHaveLength(24);
    expect(bars[14]!.ratio).toBe(1);
    expect(bars[9]!.ratio).toBe(0.25);
    expect(heatColor(0, 365)).toContain('275');
  });

  it('extrapolates and formats media progress and remaining time like the reference', () => {
    const snap: MediaSnapshot = {
      active: true,
      title: 'Blinding Lights',
      artist: 'The Weeknd',
      album: 'After Hours',
      appId: 'SpotifyAB.SpotifyMusic_abc!Spotify',
      playing: true,
      positionMs: 60_000,
      durationMs: 200_000,
      updatedAtMs: 1_000_000,
      canPrev: true,
      canNext: true,
      artKey: 'k1',
      hasArt: true,
    };
    expect(extrapolatePositionMs(snap, 1_003_000)).toBe(63_000);
    expect(extrapolatePositionMs({ ...snap, playing: false }, 1_050_000)).toBe(60_000);
    expect(extrapolatePositionMs(snap, 1_900_000)).toBe(200_000);
    expect(formatMediaTime(63_000)).toBe('1:03');
    expect(formatMediaRemaining(63_000, 200_000)).toBe('-2:17');
    expect(formatMediaRemaining(63_000, 0)).toBe('');
    expect(friendlyAppName(snap.appId)).toBe('Spotify');
    expect(friendlyAppName('cloudmusic.exe')).toBe('网易云音乐');

    const idleBars = equalizerHeights(0.8, false, 1, 6);
    expect(idleBars).toHaveLength(6);
    expect(idleBars.every((h) => h === 0.2)).toBe(true);
    const liveBars = equalizerHeights(0.9, true, 1.2, 6);
    expect(liveBars).toHaveLength(6);
    expect(Math.max(...liveBars)).toBeGreaterThan(0.5);
  });

  it('assigns primary capsule and orbiting bubbles for 1, 2, or 3 live activities', () => {
    const media: MediaSnapshot = {
      active: true,
      title: 'Track',
      artist: 'Artist',
      album: '',
      appId: 'Spotify',
      playing: true,
      positionMs: 0,
      durationMs: 180_000,
      updatedAtMs: 0,
      canPrev: true,
      canNext: true,
      artKey: 'k',
      hasArt: false,
    };
    const now = 1_000_000;
    const focus = activeFocus([trig({ id: 'f', kind: 'pomodoro', fireAtMs: now + 300_000, durationMs: 1_500_000 })], now);
    const upcoming = triggersToEvents([trig({ id: 'e', kind: 'clock', fireAtMs: now + 600_000 })])[0]!;

    expect(selectActivities({ media: null, showMedia: true, focus: null, upcoming: null })).toEqual({
      primary: 'clock',
      leftBubble: null,
      rightBubble: null,
    });
    // 经典模式下取消计时器左右伴随小球：媒体占主槽时 focus 不再落入左右圆泡，日程/天气等非计时器圆泡保留
    expect(selectActivities({ media, showMedia: true, focus, upcoming: null })).toEqual({
      primary: 'media',
      leftBubble: null,
      rightBubble: null,
    });
    expect(selectActivities({ media, showMedia: true, focus, upcoming })).toEqual({
      primary: 'media',
      leftBubble: null,
      rightBubble: 'calendar',
    });
    // 暂停中的浏览器视频 / 音乐不应占用灵动岛收起态或圆泡，恢复为时钟/其他活动
    expect(
      selectActivities({
        media: { ...media, playing: false },
        showMedia: true,
        focus: null,
        upcoming: null,
      }),
    ).toEqual({
      primary: 'clock',
      leftBubble: null,
      rightBubble: null,
    });
    expect(
      selectActivities({
        media: { ...media, playing: false },
        showMedia: true,
        focus,
        upcoming: null,
      }),
    ).toEqual({
      primary: 'focus',
      leftBubble: null,
      rightBubble: null,
    });
    // 关闭媒体显示后只剩专注 + 日程
    expect(selectActivities({ media, showMedia: false, focus, upcoming })).toEqual({
      primary: 'focus',
      leftBubble: null,
      rightBubble: 'calendar',
    });
    // 录屏优先级最高，音乐与日程退居左右小圆泡（计时器不落入左右小球）
    expect(
      selectActivities({
        recording: { active: true, elapsedMs: 12_000, frames: 240 },
        media,
        showMedia: true,
        focus,
        upcoming,
      }),
    ).toEqual({
      primary: 'recording',
      leftBubble: 'media',
      rightBubble: 'calendar',
    });
    // 后台任务 / 闭麦 / 防息屏常亮按优先级正确落入胶囊与伴随圆泡
      expect(
        selectActivities({
          taskActive: true,
          media: null,
          showMedia: true,
          focus: null,
          upcoming: null,
          micMuted: true,
          keepAwake: true,
        }),
      ).toEqual({
        primary: 'task',
        leftBubble: 'mic',
        rightBubble: 'awake',
      });
      // 天气参与伴随圆泡：空闲时不重复占圆泡；有活动时自动补位到伴随圆泡
      expect(
        selectActivities({
          media: null,
          showMedia: true,
          focus: null,
          upcoming: null,
          showWeather: true,
        }),
      ).toEqual({
        primary: 'clock',
        leftBubble: null,
        rightBubble: null,
      });
      expect(
        selectActivities({
          media,
          showMedia: true,
          focus: null,
          upcoming: null,
          showWeather: true,
        }),
      ).toEqual({
        primary: 'media',
        leftBubble: null,
        rightBubble: 'weather',
      });
      expect(
        selectActivities({
          media,
          showMedia: true,
          focus,
          upcoming: null,
          showWeather: true,
        }),
      ).toEqual({
        primary: 'media',
        leftBubble: null,
        rightBubble: 'weather',
      });
      // 日程与天气共享左右伴随圆泡（计时器不占用圆泡）
      expect(
        selectActivities({
          media,
          showMedia: true,
          focus,
          upcoming,
          showWeather: true,
        }),
      ).toEqual({
        primary: 'media',
        leftBubble: 'calendar',
        rightBubble: 'weather',
      });
    });

    it('computes monotonic countdown progress and compact orbit labels for upcoming events', () => {
      expect(formatOrbitCountdown(0)).toBe('0s');
      expect(formatOrbitCountdown(42_000)).toBe('42s');
      expect(formatOrbitCountdown(18 * 60_000)).toBe('18m');
      expect(formatOrbitCountdown(90 * 60_000)).toBe('1.5h');
      expect(formatOrbitCountdown(125 * 60_000)).toBe('2h');

      const armedAt = new Date(2026, 1, 9, 13, 0).getTime();
      const targetAt = new Date(2026, 1, 9, 14, 0).getTime();
      const ev = triggersToEvents([
        trig({ id: 'meet', kind: 'clock', fireAtMs: targetAt, updatedAt: armedAt }),
      ])[0]!;

      const mid = eventCountdown(ev, armedAt + 30 * 60_000);
      expect(mid.progress).toBeCloseTo(0.5, 4);
      expect(mid.shortLabel).toBe('30m');
      expect(mid.clockLabel).toBe('30:00');
      expect(mid.color).toBe(ISLAND_COLORS.green);

      const soon = eventCountdown(ev, targetAt - 5 * 60_000);
      expect(soon.progress).toBeCloseTo(55 / 60, 4);
      expect(soon.shortLabel).toBe('5m');
      expect(soon.color).toBe(ISLAND_COLORS.orange);

      const urgent = eventCountdown(ev, targetAt - 45_000);
      expect(urgent.shortLabel).toBe('45s');
      expect(urgent.clockLabel).toBe('00:45');
      expect(urgent.color).toBe('#ff453a');
    });

  it('formats live network speeds across B/s, KB/s, and MB/s ranges', () => {
    expect(formatNetSpeed(0)).toBe('0 B/s');
    expect(formatNetSpeed(512)).toBe('512 B/s');
    expect(formatNetSpeed(2560)).toBe('2.5 KB/s');
    expect(formatNetSpeed(128 * 1024)).toBe('128 KB/s');
    expect(formatNetSpeed(3.4 * 1024 * 1024)).toBe('3.4 MB/s');
    expect(formatNetSpeed(42 * 1024 * 1024)).toBe('42 MB/s');
  });

  it('formats Pomodoro clocks, accent colors, and stopwatch elapsed states cleanly', () => {
    expect(formatPomodoroClock(25 * 60_000)).toBe('25:00');
    expect(formatPomodoroClock(5 * 60_000 + 200)).toBe('05:01');
    expect(formatPomodoroClock(75 * 60_000)).toBe('1:15:00');
    expect(formatPomodoroClock(9_400, true)).toBe('00:09');

    const sw = quickTimerToFocus(
      {
        mode: 'stopwatch',
        totalMs: 60_000,
        endAtMs: 0,
        startedAtMs: 1_000,
        elapsedMs: 12_000,
        paused: false,
        remainingMs: 0,
        label: 'Stopwatch',
      },
      16_000,
    );
    expect(sw?.mode).toBe('stopwatch');
    expect(sw?.remainingMs).toBe(27_000);
    expect(focusAccentColor(sw)).toBe('#38bdf8');
    expect(focusAccentColor(sw ? { ...sw, paused: true } : null)).toBe(ISLAND_COLORS.gray);
    expect(focusAccentColor(null, 'focus')).toBe(ISLAND_COLORS.orange);
    expect(focusAccentColor(null, 'break')).toBe(ISLAND_COLORS.mint);
  });
});

describe('regionSender', () => {
  it('holds the previous region while shrinking and drops it after expiry', () => {
    const big = [{ x: 0, y: 0, width: 400, height: 200 }];
    const small = [{ x: 100, y: 0, width: 200, height: 40 }];
    let r = nextRegion({ key: '', current: [], held: [] }, big, 0, 700);
    expect(r.changed).toBe(true);
    r = nextRegion(r.state, small, 10, 700);
    expect(r.rects).toHaveLength(2);
    expect(r.nextExpiry).toBe(710);
    r = nextRegion(r.state, small, 800, 700);
    expect(r.rects).toEqual(small);
  });

  it('centres the pill box with flare padding, floating offset, and orbiting bubbles', () => {
    const box = islandPillBox(640, 228, 34, 14, 18);
    expect(box).toEqual({ x: 192, y: 0, width: 256, height: 52 });
    const floating = islandPillBox(640, 228, 34, 14, 18, 10);
    expect(floating).toEqual({ x: 192, y: 0, width: 256, height: 62 });
    const bubbles = islandBubbleBoxes(640, 228, 34, 10, true, true, 34, 10, 8);
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0]!.x).toBeLessThan(192);
    expect(bubbles[1]!.x).toBeGreaterThan(206 + 228);
    expect(clipToWindow({ x: -5.5, y: 0, width: 20.2, height: 10 }, 640, 320)).toEqual({
      x: 0,
      y: 0,
      width: 15,
      height: 10,
    });
  });
});

describe('weatherUtils', () => {
  it('formats Celsius/Fahrenheit temperatures, ranges, wind scale, and AQI labels', () => {
    expect(formatTemp(20, 'c')).toBe('20°C');
    expect(formatTemp(20, 'f')).toBe('68°F');
    expect(formatTempRange(7, 15, 'c')).toBe('7 ~ 15°C');
    expect(kmhToBeaufort(24)).toBe(4);
    expect(weatherConditionLabel(61, 'zh-CN')).toBe('小雨');
    expect(weatherConditionLabel(61, 'en-US')).toBe('Light Rain');
    expect(aqiMeta(1, 'zh-CN').label).toBe('优');
    expect(weatherHeroTheme(0, true).bg).toBe('#ffd400');
    expect(weatherHeroTheme(2, true).bg).toBe('#a9c3ce');
    expect(weatherHeroTheme(0, false).dark).toBe(true);
    expect(windDirectionArrow(225)).toBe('↗');
    expect(
      pickHourlyStrip(
        Array.from({ length: 12 }, (_, i) => ({
          time: `2026-12-10T${String(10 + i).padStart(2, '0')}:00`,
          temperature: 20,
          feelsLike: 20,
          code: 0,
          rainProb: 0,
          precipMm: 0,
          windKmh: 10,
          windDirDeg: 45,
          humidity: 50,
          uv: 3,
        })),
        2,
        2,
        6,
      ).map((h) => h.time.slice(11, 13)),
    ).toEqual(['12', '14', '16', '18', '20']);
  });

  it('computes 2-hour rain outlook start/stop timing and generates summaries', () => {
    const baseMs = Date.parse('2026-12-10T14:00:00+08:00');
    const mins = Array.from({ length: 24 }, (_, i) => ({
      time: new Date(baseMs + i * 5 * 60_000).toISOString(),
      precip: i >= 5 && i < 12 ? 0.4 : 0,
      spanMinutes: 5,
    }));
    const snap: WeatherSnapshot = {
      city: {
        name: '五常街道 · 余杭区 · 杭州市 · 浙江省 · 中国',
        latitude: 30.27,
        longitude: 120.02,
        locationId: '101210106',
        countryCode: 'CN',
        timeZone: 'Asia/Shanghai',
      },
      isAuto: true,
      displayName: '五常街道',
      displayParent: '余杭区',
      timeZone: 'Asia/Shanghai',
      utcOffsetSecs: 28800,
      fetchedAtMs: baseMs,
      sourceId: 'xiaomi',
      sourceName: '小米天气',
      stale: false,
      offlineError: null,
      temperature: 12,
      feelsLike: 11,
      humidity: 86,
      weatherCode: 3,
      isDay: true,
      windKmh: 24,
      windDirDeg: 45,
      windDir: '东北风',
      windScale: 4,
      pressureHpa: 1015,
      visibilityKm: 10,
      uv: 2,
      summary: null,
      minuteSummary: null,
      minutes: mins,
      hours: [],
      days: [],
      air: { aqi: 32, standard: 'cn-mee', level: 1, pm25: 14, pm10: 26, primary: null, advice: null },
      warnings: [],
    };
    const outlook = computeRainOutlook(snap, baseMs);
    expect(outlook).not.toBeNull();
    expect(outlook!.any).toBe(true);
    expect(outlook!.raining).toBe(false);
    expect(outlook!.startsIn).toBe(25);
    expect(outlook!.stopsIn).toBe(60);
    expect(buildWeatherSummary(snap, 'c', 'zh-CN', baseMs)).toContain('25 分钟');
  });

  it('lets wheel switch panels when vertical/horizontal lists do not overflow', () => {
    // 日历待办较少，内容高度 <= 容器高度（含 1~2px 分数缩放容差）：不拦截滚轮，直接切面板
    expect(shouldYieldWheel({ axis: 'vertical', scrollHeight: 120, clientHeight: 120 }, 0, 100)).toBe(false);
    expect(shouldYieldWheel({ axis: 'vertical', scrollHeight: 122, clientHeight: 120 }, 0, 100)).toBe(false);
    // 待办较多需要滚动时：纵向滚轮归列表滚动，横向手势仍允许切面板
    expect(shouldYieldWheel({ axis: 'vertical', scrollHeight: 240, clientHeight: 120 }, 0, 100)).toBe(true);
    expect(shouldYieldWheel({ axis: 'vertical', scrollHeight: 240, clientHeight: 120 }, 80, 10)).toBe(false);
    // 歌词容器仅在存在多行同步歌词时拦截纵向滚轮
    expect(shouldYieldWheel({ axis: 'vertical', scrollableFlag: false }, 0, 100)).toBe(false);
    expect(shouldYieldWheel({ axis: 'vertical', scrollableFlag: true }, 0, 100)).toBe(true);
    // 横向滚动条仅在真正溢出时拦截滚轮
    expect(shouldYieldWheel({ axis: 'horizontal', scrollWidth: 300, clientWidth: 300 }, 0, 100)).toBe(false);
    expect(shouldYieldWheel({ axis: 'horizontal', scrollWidth: 460, clientWidth: 300 }, 0, 100)).toBe(true);
    // 番茄钟刻度尺旋钮始终独占滚轮
    expect(shouldYieldWheel({ axis: 'always' }, 0, 100)).toBe(true);
  });

  it('reports elapsed browsing minutes without exposing a paused or private scene', async () => {
    const translate = await createInstance().init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zhCN } } });
    const browsing = {
      scene: 'distract',
      continuousMs: 12 * 60_000 + 59_000,
      privacyShield: false,
      capturePaused: false,
      todayFocusPct: 60,
    };
    expect(screenTimeCaption(browsing, translate)).toBe('已浏览 12 分钟');
    expect(screenTimeCaption({ ...browsing, continuousMs: 59_000 }, translate)).toBe('浏览中');
    expect(screenTimeCaption({ ...browsing, privacyShield: true }, translate)).toBe('隐私模式');
    expect(screenTimeCaption({ ...browsing, privacyBlur: true }, translate)).toBe('防窥模式');
    expect(screenTimeCaption({ ...browsing, capturePaused: true }, translate)).toBe('已暂停');
    expect(screenTimeCaption({ ...browsing, scene: 'video_learn' }, translate)).toBe('学习中');
    expect(screenTimeCaption({ ...browsing, scene: 'rest' }, translate)).toBe('休息中');
  });

  it('surfaces screen-time urgent and ambient states into primary pill or orbit bubbles', () => {
    const now = 1_700_000_000_000;
    const baseSt: IslandScreenTimePayload = {
      scene: 'flow',
      appName: 'VS Code',
      exeKey: 'code.exe',
      subwindowName: 'main.ts',
      domain: null,
      stage: 'flow',
      continuousMs: 2 * 60_000,
      driftLevel: 0,
      triggerDriftBanner: false,
      returnAppName: null,
      focusProgress: 0.65,
      distractBudgetLeft: 0.8,
      todayActiveMs: 3_600_000,
      todayFocusPct: 78,
      restUntilMs: 0,
      privacyShield: false,
      capturePaused: false,
    };

    // 短于 5 分钟的普通心流静默不打扰
    expect(resolveScreenTimeVisual(baseSt, now)).toBeNull();
    const rest = { ...baseSt, scene: 'rest', restUntilMs: now + 60_000 };
    expect(resolveScreenTimeVisual(rest, now)?.color).toBe(ISLAND_COLORS.mint);

    // 连续分心 >= 3 分钟（driftLevel >= 2）进入高优先态并占据主胶囊（或伴随圆泡）
    const driftSt: IslandScreenTimePayload = {
      ...baseSt,
      scene: 'distract',
      appName: 'Edge',
      domain: 'bilibili.com',
      stage: 'distract',
      continuousMs: 4 * 60_000,
      driftLevel: 2,
      distractBudgetLeft: 0.5,
    };
    const driftVis = resolveScreenTimeVisual(driftSt, now);
    expect(driftVis?.urgent).toBe(true);
    expect(driftVis?.color).toBe('#ff6b4a');
    expect(
      selectActivities({
        media: null,
        showMedia: true,
        focus: null,
        upcoming: null,
        screenTime: driftSt,
        showScreenTime: true,
        now,
      }),
    ).toEqual({ primary: 'screentime', leftBubble: null, rightBubble: null });

    // 正在播放音乐 + 深度心流 >= 5 分钟：音乐占主胶囊，屏幕时间专注圆环退居右侧伴随圆泡
    const deepFlowSt: IslandScreenTimePayload = { ...baseSt, continuousMs: 12 * 60_000 };
    const playingMedia: MediaSnapshot = {
      active: true,
      playing: true,
      title: 'Track',
      artist: 'Artist',
      album: '',
      appId: 'Spotify',
      positionMs: 10_000,
      durationMs: 180_000,
      updatedAtMs: now,
      canNext: true,
      canPrev: true,
      hasArt: false,
      artKey: '',
    };
    expect(
      selectActivities({
        media: playingMedia,
        showMedia: true,
        focus: null,
        upcoming: null,
        screenTime: deepFlowSt,
        showScreenTime: true,
        now,
      }),
    ).toEqual({ primary: 'media', leftBubble: null, rightBubble: 'screentime' });
  });
});
