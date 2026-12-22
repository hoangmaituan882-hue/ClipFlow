// 与 Rust 侧序列化结构一一对应（serde rename_all = camelCase）。

export interface InputStatsSettings {
  enabled: boolean;
  mouseDpi: number;
  dailyKeyGoal: number;
  ignoreAutoRepeat: boolean;
  retentionDays: number;
  excludedApps: string[];
  autoAdaptHardware: boolean;
  selectedKeyboardId: string;
  selectedMouseId: string;
  customKeyboardName: string;
  customMouseName: string;
  keyboardLayout: KeyboardLayoutPreset;
  keyboardFinish: HardwareFinish;
  mouseShape: MouseShapePreset;
  mouseFinish: HardwareFinish;
}

export type KeyboardLayoutPreset = 'tkl87' | 'compact75' | 'compact65' | 'full104';
export type MouseShapePreset = 'symmetrical' | 'ergonomic' | 'compact';
export type HardwareFinish = 'silver' | 'obsidian' | 'frost' | 'cobalt';

// ───────────────────────── 键盘记录与鼠标里程 ─────────────────────────

export type InputRange = 'day' | 'week' | 'month' | 'all';

export interface InputReportQuery {
  range: InputRange;
  anchorDay?: string | null;
  appId?: string | null;
  brushStart?: string | null;
  brushEnd?: string | null;
  mouseDpi?: number | null;
}

export interface InputTimelineBucket {
  id: string;
  label: string;
  keystrokes: number;
  mouseMeters: number;
  clicks: number;
  activeSecs: number;
  topAppName: string;
}

export interface KeyAppShare {
  appId: string;
  appName: string;
  count: number;
}

export interface InputKeyStat {
  keyCode: string;
  count: number;
  topApps: KeyAppShare[];
}

export interface InputAppStat {
  appId: string;
  appName: string;
  appIcon: string | null;
  keystrokes: number;
  mouseMeters: number;
  leftClicks: number;
  rightClicks: number;
  scrollTicks: number;
  activeSecs: number;
  topKeys: [string, number][];
  sparkline: number[];
}

export interface InputComboStat {
  combo: string;
  count: number;
  topAppName: string;
}

export interface InputHourClockCell {
  hour: number;
  keystrokes: number;
  mouseMeters: number;
  clicks: number;
  activeSecs: number;
  topAppName: string;
}

export interface InputDwellBucket {
  bucketMs: number;
  count: number;
}

export interface WeeklyDayStack {
  day: string;
  weekdayIdx: number;
  totalKeys: number;
  top1Keys: number;
  top2Keys: number;
  otherKeys: number;
}

export interface CalendarHeatCell {
  day: string;
  keystrokes: number;
  mouseMeters: number;
}

export interface InputReport {
  range: InputRange;
  startDay: string;
  endDay: string;
  mouseDpi: number;
  totalKeystrokes: number;
  prevKeystrokes: number;
  totalMouseMeters: number;
  prevMouseMeters: number;
  totalLeftClicks: number;
  totalRightClicks: number;
  totalMiddleClicks: number;
  totalScrollTicks: number;
  totalActiveSecs: number;
  peakHour: number | null;
  peakHourKeys: number;
  streakDays: number;
  bestDay: [string, number] | null;
  allTimeKeystrokes: number;
  allTimeMouseMeters: number;
  backspaceCount: number;
  comboTotal: number;
  timeline: InputTimelineBucket[];
  hourlyClock: InputHourClockCell[];
  keys: InputKeyStat[];
  apps: InputAppStat[];
  combos: InputComboStat[];
  dwellBuckets: InputDwellBucket[];
  tapCount: number;
  holdCount: number;
  medianDwellMs: number;
  weeklyStack: WeeklyDayStack[];
  weeklyStackLabels: [string, string];
  calendarDays: CalendarHeatCell[];
}

export interface InputStatsTick {
  todayKeystrokes: number;
  todayMouseMeters: number;
  enabled: boolean;
  recentKeys: string[];
}

export interface KnownInputApp {
  appId: string;
  appName: string;
  appIcon: string | null;
  keystrokes: number;
  excluded: boolean;
}

export interface DetectedInputDevice {
  id: string;
  kind: 'keyboard' | 'mouse';
  name: string;
  brand: string;
  connection: 'wireless_24g' | 'bluetooth' | 'wired';
  vid: string | null;
  pid: string | null;
  isActive: boolean;
  suggestedLayout: KeyboardLayoutPreset | null;
  suggestedShape: MouseShapePreset | null;
  suggestedFinish: HardwareFinish;
  specBadge: string;
  suggestedDpi: number | null;
  keyOrButtonCount: number | null;
}

export interface InputHardwareSnapshot {
  keyboards: DetectedInputDevice[];
  mice: DetectedInputDevice[];
  measuredMouseHz: number;
  activeKeyboardId: string | null;
  activeMouseId: string | null;
}
