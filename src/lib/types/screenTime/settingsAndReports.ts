// 屏幕时间配置、健康提醒、免打扰状态与周期报告类型。

import type { ScreenRecordMaintenanceRun, ScreenTimeUiMode } from './simple';

export interface ScreenRecordSettings {
  uiMode?: ScreenTimeUiMode;
  enabled: boolean;
  captureEnabled: boolean;
  captureDir: string;
  captureIntervalSecs: number;
  dedupeSensitivity?: 'off' | 'loose' | 'balanced' | 'strict';
  targetSizeEnabled?: boolean;
  imageFormat?: 'webp' | 'jpeg' | 'png';
  imageQualityTier?: 'compact' | 'high' | 'lossless';
  idleOcrAfterSecs?: number;
  autoStartCaptureOnOpen?: boolean;
  targetKb: number;
  storageQuotaMb: number;
  retentionDays: number;
  compressAfterDays: number;
  compressTargetKb: number;
  expireAfterDays: number;
  keepStarred: boolean;
  autoMaintenance: boolean;
  lastMaintenance: ScreenRecordMaintenanceRun | null;
  idleAwaySecs: number;
  skipPrivateWindows: boolean;
  autoRedactSensitive: boolean;
  privacyBlur: boolean;
  islandSync: boolean;
  driftNudgeMins: number;
  dailyFocusGoalMins: number;
  dailyDistractBudgetMins: number;
  eventWindowMins: 5 | 15 | 30;
  chatModel: string;
  momentsModel: string;
  imageModel: string;
  segmentDurationSecs: number;
  segmentSampleIntervalSecs: number;
  autoSummarize: boolean;
  mergeEnabled: boolean;
  mergeMaxSpanSecs: number;
  mergeMaxGapSecs: number;
  mergeMaxEvents: number;
  momentsPromptAddon: string;
  ocrPrimaryEngine?: 'auto' | 'siliconflow' | 'custom_vlm' | 'paddle' | 'rapid' | 'system' | string;
  ocrSiliconflowModel?: string;
  ocrCustomModel?: string;
  ocrUpgradeMode?: 'background_slow' | 'smart_low_conf' | 'manual' | 'local_only' | string;
  captureOcrMode?: 'deferred' | 'realtime' | string;
  ocrAutoFallback?: boolean;
  ocrFallbackChain?: string[];
  ocrConfidenceThreshold?: number;
  ocrCloudMinIntervalSecs?: number;
  ocrCloudDailyCap?: number;
  allowCloudOcr?: boolean;
  allowAiMoments?: boolean;
  allowAiAssistant?: boolean;
  allowAiLife?: boolean;
  notifications?: ScreenTimeNotificationSettings;
}

export interface AppUsageLimit {
  exeKey: string;
  displayName: string;
  minutesPerDay: number;
  enabled: boolean;
}

export interface ScreenTimeNotificationSettings {
  sedentaryEnabled: boolean;
  sedentaryMinutes: number;
  sedentaryBreakMinutes: number;
  eyeEnabled: boolean;
  eyeIntervalMinutes: number;
  lateNightEnabled: boolean;
  lateNightAfter: string;
  appLimits: AppUsageLimit[];
  weeklyReportPrompt: boolean;
  dndWhenFullscreen: boolean;
  dndFollowFocusAssist: boolean;
  dndMaxDeferMinutes: number;
  dndQuietHours: boolean;
  dndQuietStart: string;
  dndQuietEnd: string;
  dndDeferTimers: boolean;
}

export interface IslandHealthReminderPayload {
  id: number;
  kind: 'sedentary' | 'eye' | 'late_night' | 'app_limit' | 'weekly' | string;
  title: string;
  body: string;
  button: string;
  canSnooze: boolean;
  snoozeMinutes: number;
  deferred: boolean;
  preview: boolean;
  exeKey: string | null;
  minutes: number | null;
}

export interface IslandDndStatus {
  active: boolean;
  fullscreen: boolean;
  presentation: boolean;
  focusAssist: boolean;
  quietHours: boolean;
  pendingCount: number;
}

export interface ReminderHistoryEntry {
  tsMs: number;
  kind: string;
  title: string;
  body: string;
  deferred: boolean;
}

export type ReportPeriodKind = 'week' | 'month' | 'year';

export interface ReportAppItem {
  appId: number;
  exeKey: string;
  displayName: string;
  iconRelPath: string | null;
  dominantColor: string | null;
  stage: string;
  secs: number;
  sharePct: number;
  colorIndex: number;
}

export interface ReportDayItem {
  dayKey: string;
  weekday: number;
  secs: number;
  perAppSecs: number[];
  otherSecs: number;
}

export interface ReportLatestUse {
  dayKey: string;
  clockHhmm: string;
  tsMs: number;
}

export interface ReportLongestFocus {
  appId: number;
  appName: string;
  stage: string;
  secs: number;
  dayKey: string;
}

export interface ReportKeyCount {
  key: string;
  count: number;
}

export interface ReportComboCount {
  combo: string;
  count: number;
}

export interface ReportInputSummary {
  keys: number;
  leftClicks: number;
  rightClicks: number;
  middleClicks: number;
  totalClicks: number;
  scrollTicks: number;
  mouseMm: number;
  topKeys: ReportKeyCount[];
  topShortcuts: ReportComboCount[];
}

export interface PeriodReportPayload {
  kind: ReportPeriodKind;
  title: string;
  periodOrdinal: number | null;
  anchorDayKey: string;
  startDayKey: string;
  endDayKey: string;
  canGoNext: boolean;
  hasData: boolean;
  totalSecs: number;
  prevTotalSecs: number;
  deltaSecs: number;
  dailyAvgSecs: number;
  activeDays: number;
  totalDays: number;
  avgFirstUseHhmm: string | null;
  screenFunChip: string;
  keysFunLine: string;
  clicksFunLine: string;
  mouseFunLine: string;
  scrollFunLine: string;
  summaryLine: string;
  anonymousSummaryLine: string;
  topStackApps: ReportAppItem[];
  daily: ReportDayItem[];
  hourly: number[];
  ranking: ReportAppItem[];
  busiestDay: ReportDayItem | null;
  latestUse: ReportLatestUse | null;
  longestFocus: ReportLongestFocus | null;
  input: ReportInputSummary;
}

export interface WeeklyPromptStatus {
  shouldShow: boolean;
  weekMondayKey: string;
  weekTitle: string;
  totalSecs: number;
  activeDays: number;
  topAppName: string | null;
  funLine: string;
}

