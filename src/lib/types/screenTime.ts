// 与 Rust 侧序列化结构一一对应（serde rename_all = camelCase）。

// ───────────────────────── 屏幕时间与视觉回溯 ─────────────────────────

export type ScreenStage = 'flow' | 'create' | 'browse' | 'distract' | 'away';

export interface ScreenRecordMaintenanceRun {
  finishedAtMs: number;
  compressedCount: number;
  deletedCount: number;
  bytesFreed: number;
  failedCount: number;
  compressTargetKb: number;
}

export type ScreenTimeUiMode = 'full' | 'simple';

export interface SimpleFrameRef {
  id: number;
  tsMs: number;
  relPath: string;
  fileRev: number;
  width: number;
  height: number;
  appName: string;
  appIcon: string | null;
  domain: string | null;
  subwindowName: string;
  ocrText: string;
  windowCrop?: [number, number, number, number] | null;
  momentId?: number | null;
}

export interface SimpleMoment {
  id: number;
  sessionIds: number[];
  threadKey: string;
  threadName: string;
  colorIndex: number;
  startMs: number;
  endMs: number;
  durationMs: number;
  title: string;
  caption: string;
  rawTitle?: string | null;
  appName: string;
  appIcon: string | null;
  exeKey: string;
  exePath: string | null;
  domain: string | null;
  frameCount: number;
  cover: SimpleFrameRef | null;
}

export interface SimpleDayThread {
  key: string;
  name: string;
  colorIndex: number;
  category: string;
  iconRelPath: string | null;
  domain: string | null;
  durationMs: number;
  segments: [number, number][];
  moments: SimpleMoment[];
}

export interface SimpleStripSegment {
  momentId: number;
  threadKey: string;
  colorIndex: number;
  startMs: number;
  endMs: number;
  isTopThread: boolean;
}

export interface SimpleAwayGap {
  startMs: number;
  endMs: number;
  durationMs: number;
}

export interface SimpleDayPayload {
  dayKey: string;
  headline: string;
  activeMs: number;
  spanStartMs: number;
  spanEndMs: number;
  threads: SimpleDayThread[];
  strip: SimpleStripSegment[];
  awayGaps: SimpleAwayGap[];
  allMoments: SimpleMoment[];
  momentFrames?: Record<string, SimpleFrameRef[]>;
  recentFrames: SimpleFrameRef[];
  activeDaysInMonth: string[];
}

export interface SimpleThreadTile {
  key: string;
  name: string;
  colorIndex: number;
  category: string;
  iconRelPath: string | null;
  domain: string | null;
  weekMs: number;
  activeDays?: number;
  latestDayKey: string;
  laneSpan: [number, number];
  laneSegments: [number, number][];
  cover: SimpleFrameRef | null;
}

export interface SimpleThreadsPayload {
  endDayKey: string;
  days?: number;
  tiles: SimpleThreadTile[];
}

export interface SimpleThreadDetailDay {
  dayKey: string;
  durationMs?: number;
  moments: SimpleMoment[];
}

export interface SimpleThreadDetailPayload {
  key: string;
  name: string;
  colorIndex: number;
  category: string;
  iconRelPath: string | null;
  totalMs: number;
  activeDayCount?: number;
  totalMomentCount?: number;
  days: SimpleThreadDetailDay[];
  hasMore?: boolean;
  nextBeforeDayKey?: string | null;
}

export interface SimplePlaceBreakdown {
  label: string;
  appName: string;
  appIcon: string | null;
  domain: string | null;
  exePath: string | null;
  durationMs: number;
}

export interface SimpleThreadOption {
  key: string;
  name: string;
  colorIndex: number;
}

export interface SimpleMomentDetailPayload {
  moment: SimpleMoment;
  frames: SimpleFrameRef[];
  places: SimplePlaceBreakdown[];
  availableThreads: SimpleThreadOption[];
}

export interface SimpleCanvasPlace {
  placeKey: string;
  label: string;
  sublabel: string;
  appIcon: string | null;
  domain: string | null;
  durationMs: number;
  visitCount: number;
  momentId: number;
  frames: SimpleFrameRef[];
}

export interface SimpleCanvasCluster {
  threadKey: string;
  name: string;
  colorIndex: number;
  durationMs: number;
  places: SimpleCanvasPlace[];
}

export interface SimpleCanvasDayStub {
  dayKey: string;
  activeMs: number;
  topThreads: string[];
}

export interface SimpleCanvasPayload {
  dayKey: string;
  activeMs: number;
  clusters: SimpleCanvasCluster[];
  recentDays: SimpleCanvasDayStub[];
}

export interface SimpleSearchHit {
  frame: SimpleFrameRef;
  momentId: number | null;
  dayKey: string;
  title: string;
  threadName: string;
  matchedLine: string;
  matchRects?: [number, number, number, number][];
}

export interface SimpleSearchPayload {
  query: string;
  total: number;
  hits: SimpleSearchHit[];
  pendingOcrCount?: number;
}

export interface SimpleResumePlace {
  label: string;
  kind: 'site' | 'app' | string;
  appName: string;
  appIcon: string | null;
  domain: string | null;
  exeKey: string;
  exePath: string | null;
  durationMs: number;
}

export interface SimpleResumeRow {
  threadKey: string;
  name: string;
  colorIndex: number;
  leftOff: string;
  lastSeenMs: number;
  iconRelPath: string | null;
  isCurrent: boolean;
  preview: SimpleFrameRef | null;
  places: SimpleResumePlace[];
}

export interface SimpleResumePayload {
  nowMs: number;
  rows: SimpleResumeRow[];
}

export interface SimpleResumeOutcome {
  threadName: string;
  opened: string[];
  failed: string[];
}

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

export interface SrApp {
  id: number;
  exeKey: string;
  displayName: string;
  exePath: string | null;
  iconRelPath: string | null;
  dominantColor: string | null;
  defaultStage: ScreenStage;
  privacyMode: 'capture' | 'track_only' | 'ignore';
  customEnabled: boolean;
  customIntervalS: number | null;
  customTargetKb: number | null;
  updatedAt: number;
}

export interface SrProject {
  id: string;
  groupName: string;
  name: string;
  color: string;
  repoPatterns: string[];
  sortOrder: number;
  archived: boolean;
  createdAt: number;
}

export interface SrRule {
  id: number;
  matchKind: 'app' | 'domain' | 'title' | 'path' | 'keyword';
  pattern: string;
  appId: number | null;
  targetStage: ScreenStage | null;
  targetProjectId: string | null;
  priority: number;
  hitsTotal: number;
  hitsWeek: number;
  enabled: boolean;
  origin: string;
  createdAt: number;
}

export interface SrSessionItem {
  id: number;
  startMs: number;
  endMs: number;
  durationMs: number;
  appId: number | null;
  exeKey: string;
  appName: string;
  appIcon: string | null;
  appColor: string | null;
  titleId: number | null;
  rawTitle: string;
  subwindowName: string;
  domain: string | null;
  filePath: string | null;
  gitRepo: string | null;
  stage: ScreenStage;
  projectId: string | null;
  projectName: string | null;
  projectColor: string | null;
  ruleId: number | null;
  source: 'auto' | 'manual' | 'away';
  manualNote: string | null;
  manualTag?: string | null;
  keystrokes: number;
  briefGlance: boolean;
}

export interface SrCompanionSpan {
  id: number;
  startMs: number;
  endMs: number;
  kind: 'music' | 'call' | 'alongside';
  label: string;
  appId: number | null;
  appName: string | null;
  appIcon: string | null;
}

export interface SrCalendarEvent {
  id: string;
  calendarName: string;
  title: string;
  startMs: number;
  endMs: number;
  color: string | null;
  source?: 'note' | 'manual' | string;
  noteId?: string | null;
}

export interface UpsertCalendarEventInput {
  id?: string | null;
  title: string;
  startMs: number;
  endMs: number;
  calendarName?: string | null;
  color?: string | null;
}

export interface StageTotals {
  flowMs: number;
  createMs: number;
  browseMs: number;
  distractMs: number;
  awayMs: number;
  activeMs: number;
}

export interface HourStageBucket {
  hour: number;
  flowMs: number;
  createMs: number;
  browseMs: number;
  distractMs: number;
  awayMs: number;
  switches: number;
}

export interface TopAppEntry {
  appId: number;
  exeKey: string;
  displayName: string;
  iconRelPath: string | null;
  dominantColor: string | null;
  stage: ScreenStage;
  durationMs: number;
  sharePct: number;
  keystrokes: number;
  frameCount: number;
}

export interface ProjectShare {
  projectId: string;
  name: string;
  groupName: string;
  color: string;
  durationMs: number;
  sharePct: number;
}

export interface DriftTriggerPair {
  fromApp: string;
  toApp: string;
  count: number;
  totalDistractMs: number;
}

export interface DayOverview {
  dayKey: string;
  dayStartMs: number;
  dayEndMs: number;
  totals: StageTotals;
  focusPct: number;
  deepStreakMs: number;
  totalKeystrokes: number;
  switchCount: number;
  switchesPerHour: number;
  briefGlanceCount: number;
  peakHour: number | null;
  frameCount: number;
  frameBytes: number;
  prevDayActiveMs: number;
  prevDayFocusPct: number;
  hourly: HourStageBucket[];
  topApps: TopAppEntry[];
  projects: ProjectShare[];
  driftTriggers: DriftTriggerPair[];
  sessions: SrSessionItem[];
  companions: SrCompanionSpan[];
  calendarEvents: SrCalendarEvent[];
}

export interface WeekHeatCell {
  dayKey: string;
  dayLabel: string;
  hour: number;
  balance: number;
  activeMs: number;
  focusMs: number;
  distractMs: number;
}

export interface WeekDayStrip {
  dayKey: string;
  weekday: number;
  totals: StageTotals;
  focusPct: number;
  topAppName: string | null;
}

export interface WeekCategoryApp {
  appId: number;
  displayName: string;
  iconRelPath: string | null;
  dominantColor: string | null;
  durationMs: number;
  deltaMs: number;
}

export interface WeekCategoryGroup {
  stage: ScreenStage;
  totalMs: number;
  deltaMs: number;
  apps: WeekCategoryApp[];
}

export interface AppNetworkNode {
  appId: number;
  displayName: string;
  iconRelPath: string | null;
  dominantColor: string | null;
  stage: ScreenStage;
  durationMs: number;
}

export interface AppNetworkEdge {
  sourceId: number;
  targetId: number;
  count: number;
  isDrift: boolean;
}

export interface SankeyLink {
  stage: ScreenStage;
  appId: number;
  appName: string;
  appIcon: string | null;
  appColor: string | null;
  durationMs: number;
}

export interface WeekTopApp {
  appId: number;
  displayName: string;
  iconRelPath: string | null;
  dominantColor: string | null;
  stage: ScreenStage;
  durationMs: number;
  deltaMs: number;
}

export interface WeekOverview {
  startDay: string;
  endDay: string;
  totals: StageTotals;
  prevActiveMs: number;
  focusPct: number;
  prevFocusPct: number;
  switchCount: number;
  activeDays: number;
  heatmap: WeekHeatCell[];
  days: WeekDayStrip[];
  treemap: WeekCategoryGroup[];
  topApps?: WeekTopApp[];
  networkNodes: AppNetworkNode[];
  networkEdges: AppNetworkEdge[];
  sankeyLinks: SankeyLink[];
  sankeyTotalMs?: number;
}

export interface MonthDayCell {
  dayKey: string;
  day: number;
  weekday: number;
  totals: StageTotals;
  focusPct: number;
  topAppName: string | null;
  frameCount: number;
}

export interface MonthOverview {
  year: number;
  month: number;
  totals: StageTotals;
  focusPct: number;
  activeDays: number;
  dailyAvgMs: number;
  bestDayKey: string | null;
  bestDayMs: number;
  days: MonthDayCell[];
  topApps: TopAppEntry[];
}

export interface SidebarProjectRow {
  id: string;
  groupName: string;
  name: string;
  color: string;
  todayMs: number;
}

export interface SidebarSummary {
  dayKey: string;
  totals: StageTotals;
  focusPct: number;
  unassignedCount: number;
  currentApp: string | null;
  currentStage: ScreenStage | null;
  trackingEnabled: boolean;
  capturePaused: boolean;
  privacyBlur: boolean;
  frameBytes: number;
  projects: SidebarProjectRow[];
}

export interface AppCardSummary {
  app: SrApp;
  todayMs: number;
  todayFrames: number;
  weekMs: number;
  weekFrames: number;
  monthMs: number;
  monthFrames: number;
  totalFrames: number;
  totalBytes: number;
  lastSeenMs: number;
  latestFrameRelPath: string | null;
  latestFrameId?: number | null;
  latestFrameRev?: number;
  activeDays30: number;
  peakWindow: string | null;
  sparkline30d: number[];
}

export interface ScreenRecordLiveTick {
  dayKey: string;
  trackingEnabled: boolean;
  capturePaused: boolean;
  privacyBlur: boolean;
  currentApp: string | null;
  currentExe: string | null;
  currentTitle: string | null;
  currentStage: ScreenStage;
  currentScene: string;
  isVideoLearn: boolean;
  continuousStageMs: number;
  todayActiveMs: number;
  todayFocusPct: number;
  seq?: number;
  sessionRev?: number;
  asOfMs?: number;
}

export interface ManualSessionInput {
  startMs: number;
  endMs: number;
  stage: ScreenStage;
  projectId?: string | null;
  note: string;
  manualTag?: string | null;
  conflictPolicy?: 'fill_gaps_only' | 'keep_both';
}

export interface UpsertProjectInput {
  id?: string | null;
  groupName: string;
  name: string;
  color: string;
  repoPatterns: string[];
}

export interface UpsertRuleInput {
  matchKind: 'app' | 'domain' | 'title' | 'path' | 'keyword';
  pattern: string;
  appId?: number | null;
  targetStage?: ScreenStage | null;
  targetProjectId?: string | null;
  priority?: number;
  origin?: string;
}

export interface UpdateAppConfigInput {
  appId: number;
  defaultStage?: ScreenStage;
  privacyMode?: 'capture' | 'track_only' | 'ignore';
  customEnabled?: boolean;
  customIntervalS?: number | null;
  customTargetKb?: number | null;
}

export interface SrFrameItem {
  id: number;
  tsMs: number;
  sessionId: number | null;
  appId: number;
  exeKey: string;
  appName: string;
  appIcon: string | null;
  appColor: string | null;
  subwindowName: string;
  domain: string | null;
  relPath: string;
  width: number;
  height: number;
  bytes: number;
  ocrText: string;
  redactionsJson: string | null;
  kpm: number;
  starred?: boolean;
  note?: string;
  ocrEngine?: string;
  ocrConfidence?: number | null;
  ocrDegraded?: boolean;
  ocrUpgradedAt?: number | null;
  ocrStatus?: 'pending' | 'done' | 'failed' | 'legacy' | string;
  ocrError?: string | null;
  fileRev?: number;
}

export interface DayFrameAppSummary {
  appId: number;
  exeKey: string;
  displayName: string;
  iconRelPath: string | null;
  dominantColor: string | null;
  frameCount: number;
}

export interface DayFrameHourSeg {
  appId: number;
  appName: string;
  color: string | null;
  count: number;
}

export interface DayFrameHourBucket {
  hour: number;
  count: number;
  segments: DayFrameHourSeg[];
}

export interface DayFramesSnapshot {
  dayKey: string;
  totalCount: number;
  starredCount: number;
  notedCount: number;
  totalBytes: number;
  firstTsMs: number | null;
  lastTsMs: number | null;
  apps: DayFrameAppSummary[];
  hours: DayFrameHourBucket[];
  frames: SrFrameItem[];
  matchedCount?: number;
  hasMore?: boolean;
}

export interface AppSubwindowStat {
  titleId: number;
  subwindowName: string;
  domain: string | null;
  durationMs: number;
  frameCount: number;
  stage: ScreenStage;
}

export interface AppDetailReport {
  app: SrApp;
  dayKey: string;
  rangeDays: number;
  todayMs: number;
  todayFrames: number;
  weekMs: number;
  weekFrames: number;
  monthMs: number;
  monthFrames: number;
  totalFrames?: number;
  rangeTotalFrames?: number;
  activeDays30: number;
  dailyAvgMs: number;
  peakWindow: string | null;
  sparkline30d: number[];
  subwindows: AppSubwindowStat[];
  sessions: SrSessionItem[];
  frames: SrFrameItem[];
}

export interface SrEventItem {
  id: number;
  dayKey: string;
  windowMins: number;
  startMs: number;
  endMs: number;
  appId: number | null;
  appName: string;
  appIcon: string | null;
  projectId: string | null;
  projectName: string | null;
  projectColor: string | null;
  stage: ScreenStage;
  category: 'core' | 'personal' | 'distraction' | 'idle' | string;
  mergedCount: number;
  title: string;
  summaryMd: string;
  milestone: string | null;
  focusPct: number;
  distractPct: number;
  notes: string[];
  entities: string[];
  steps: string[];
  callQuote: string | null;
  frameIds: number[];
  framePaths: string[];
  modelId: string;
}

export interface AskMemoryReply {
  answerMd: string;
  matchedFrames: SrFrameItem[];
  matchedSessions: SrSessionItem[];
  mode: string;
  totalFrames?: number;
  ambientFrames?: SrFrameItem[];
}

export interface RecallClueHit {
  frame: SrFrameItem;
  clue: string;
}

export type RecallStreamEvent =
  | {
      type: 'init';
      runId: string;
      totalFrames: number;
      eligibleFrames: number;
      searchTerms: string[];
      sliceTotal: number;
      corpusStartMs?: number | null;
      corpusEndMs?: number | null;
    }
  | {
      type: 'batch';
      runId: string;
      sliceIndex: number;
      sliceTotal: number;
      sliceLabel: string;
      sliceStartMs: number;
      sliceEndMs: number;
      scannedFrames: number;
      totalFrames: number;
      probeFrames: SrFrameItem[];
      newMatches: RecallClueHit[];
    }
  | {
      type: 'done';
      runId: string;
      reply: AskMemoryReply;
      matchClues: Record<string, string>;
    };

export interface IslandScreenTimePayload {
  scene: 'flow' | 'create' | 'browse' | 'distract' | 'video_learn' | 'call' | 'privacy' | 'rest' | string;
  appName: string;
  exeKey: string;
  subwindowName: string;
  domain: string | null;
  stage: ScreenStage;
  continuousMs: number;
  driftLevel: number;
  triggerDriftBanner: boolean;
  returnAppName: string | null;
  focusProgress: number;
  distractBudgetLeft: number;
  todayActiveMs: number;
  todayFocusPct: number;
  restUntilMs: number;
  privacyShield: boolean;
  privacyBlur?: boolean;
  capturePaused: boolean;
}

export type IslandScreenTimeMode = 'day' | 'week' | 'month';
export type IslandScreenTimeCategory = 'productivity' | 'social' | 'browsing' | 'entertainment' | 'other';

export interface IslandCategoryTotals {
  productivityMs: number;
  socialMs: number;
  browsingMs: number;
  entertainmentMs: number;
  otherMs: number;
  totalMs: number;
}

export interface IslandAppUsage {
  appId: number;
  exeKey: string;
  displayName: string;
  iconRelPath: string | null;
  dominantColor: string | null;
  category: IslandScreenTimeCategory | string;
  durationMs: number;
  byCategory: IslandCategoryTotals;
}

export interface IslandBucket {
  key: string;
  index: number;
  weekday: number;
  isCurrent: boolean;
  cats: IslandCategoryTotals;
  unlocks: number;
  firstActiveMs: number | null;
  switches: number;
  longestFocusMs: number;
  longestFocusApp: string | null;
  apps: IslandAppUsage[];
}

export interface IslandWeekBand {
  id: string;
  startDay: number;
  endDay: number;
  startDayKey: string;
  endDayKey: string;
  isCurrent: boolean;
}

export interface IslandScreenTimeDashboard {
  mode: IslandScreenTimeMode;
  anchorDayKey: string;
  startDayKey: string;
  endDayKey: string;
  todayDayKey: string;
  currentHour: number;
  canGoNext: boolean;
  totals: IslandCategoryTotals;
  dailyAvgMs: number;
  activeDays: number;
  prevAvgMs: number;
  deltaPct: number | null;
  unlocks: number;
  firstActiveMs: number | null;
  switches: number;
  longestFocusMs: number;
  longestFocusApp: string | null;
  longestFocusDayKey: string | null;
  buckets: IslandBucket[];
  weekBands: IslandWeekBand[];
  apps: IslandAppUsage[];
}

export interface StorageFramesSummary {
  count: number;
  bytes: number;
  rawCount: number;
  rawBytes: number;
  compressedCount: number;
  compressedBytes: number;
  starredCount: number;
}

export interface StorageDayStat {
  day: string;
  count: number;
  bytes: number;
  rawCount: number;
  rawBytes: number;
  compressedCount: number;
  compressedBytes: number;
  starredCount: number;
}

export interface StorageAppDayStat {
  day: string;
  appId: number;
  appName: string;
  appIcon: string | null;
  appColor: string | null;
  count: number;
  bytes: number;
}

export interface StorageAppLedgerRow {
  appId: number;
  displayName: string;
  iconRelPath: string | null;
  dominantColor: string | null;
  defaultStage: ScreenStage;
  count: number;
  bytes: number;
  lastTsMs: number;
  spark30d: number[];
}

export interface StorageHourCell {
  weekday: number;
  hour: number;
  count: number;
  bytes: number;
}

export interface StorageFootprint {
  rawBytes: number;
  compressedBytes: number;
  databaseBytes: number;
  databaseWalBytes: number;
  iconsCacheBytes: number;
  thumbsCacheBytes?: number;
  exportsBytes: number;
  tempBytes: number;
  otherBytes: number;
  totalBytes: number;
}

export interface StorageDiskInfo {
  totalBytes: number;
  freeBytes: number;
}

export interface MaintenancePolicyInput {
  compressAfterDays: number;
  compressTargetKb: number;
  expireAfterDays: number;
  keepStarred: boolean;
  autoMaintenance: boolean;
}

export interface MaintenanceSettingsView extends MaintenancePolicyInput {
  lastRun: ScreenRecordMaintenanceRun | null;
}

export interface MaintenancePreview {
  compressCount: number;
  compressBytes: number;
  expireCount: number;
  expireBytes: number;
  expireStarredKept: number;
}

export interface StorageOverview {
  generatedAt: number;
  frames: StorageFramesSummary;
  days: StorageDayStat[];
  appDays: StorageAppDayStat[];
  apps: StorageAppLedgerRow[];
  hours: StorageHourCell[];
  footprint: StorageFootprint;
  disk: StorageDiskInfo | null;
  deviceName: string;
  platformLabel: string;
  dataDir: string;
  framesDir: string;
  defaultFramesDir: string;
  isCustomFramesDir: boolean;
  maintenance: MaintenanceSettingsView;
}

export interface SetCaptureDirResult {
  framesDir: string;
  isCustom: boolean;
  migratedCount: number;
  failedCount: number;
}

export interface ClearCacheResult {
  bytesFreed: number;
  failed: number;
}

export interface LegacyRecompressPreview {
  eligibleCount: number;
  eligibleBytes: number;
  estimatedSavedBytes: number;
  starredSkipped: number;
  pendingOcrSkipped: number;
}

export interface LegacyRecompressStatus {
  running: boolean;
  total: number;
  processed: number;
  converted: number;
  skipped: number;
  failed: number;
  bytesFreed: number;
  finished: boolean;
}

// ───────────────────────── ScreenMemo 动态底层 & AI 助手 ─────────────────────────

export interface SegmentAppShare {
  appId: number | null;
  exeKey: string;
  displayName: string;
  iconRelPath: string | null;
  dominantColor: string | null;
  frames: number;
  durationMs: number;
}

export interface SegmentTitleItem {
  appId: number | null;
  title: string;
  domain: string | null;
  frames: number;
}

export interface SegmentUsageSummary {
  requests: number;
  inputChars: number;
  outputChars: number;
  elapsedMs: number;
}

export interface DynamicsSegmentRow {
  id: number;
  dayKey: string;
  startMs: number;
  endMs: number;
  status: 'pending' | 'completed' | 'failed' | string;
  error: string | null;
  frameCount: number;
  samplesTotal: number;
  samples: SrFrameItem[];
  apps: SegmentAppShare[];
  titles: SegmentTitleItem[];
  aiProvider: string | null;
  aiModel: string | null;
  outputText: string | null;
  structuredJson: string | null;
  categories: string[];
  merged: boolean;
  mergeAttempted: boolean;
  mergeForced: boolean;
  mergePrevId: number | null;
  mergeDecisionReason: string | null;
  usage: SegmentUsageSummary;
}

export interface DynamicsBatchStatus {
  running: boolean;
  mode: '' | 'backfill' | 'rebuild' | 'single' | 'merge' | string;
  dayKey: string | null;
  activeSegmentId: number | null;
  stage: '' | 'summarizing' | 'merging' | string;
  done: number;
  total: number;
  failed: number;
  streamingText: string;
}

export interface DynamicsDaySnapshot {
  dayKey: string;
  segments: DynamicsSegmentRow[];
  recordedDays: string[];
  aiReady: boolean;
  momentsModelLabel: string | null;
  chatModelLabel: string | null;
  batch: DynamicsBatchStatus;
  malformedCount?: number;
}

export interface ProbeSlotStatus {
  slot: 'chat' | 'moments' | 'ocr' | string;
  state: 'idle' | 'ready' | 'degraded' | 'error' | 'unconfigured' | 'offline' | string;
  model: string | null;
  provider: string | null;
  latencyMs: number | null;
  supportsVision: boolean | null;
  preview: string | null;
  message: string;
  checkedAtMs: number;
}

export interface OcrChainNodeStatus {
  engine: string;
  label: string;
  available: boolean;
  state: 'ready' | 'degraded' | 'error' | 'unconfigured' | 'offline' | 'cooling' | string;
  latencyMs: number | null;
  detail: string;
}

export interface OcrQueueStats {
  pending: number;
  running: boolean;
  upgradedToday: number;
  dailyCap: number;
  activeFrameId: number | null;
  lastEngine: string | null;
}

export interface LocalOcrBackfillStatus {
  jobId: string | null;
  running: boolean;
  scope: 'day' | 'all' | 'search' | string | null;
  dayKey: string | null;
  pendingCount: number;
  failedCount: number;
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  skipped: number;
  activeFrameId: number | null;
  autoIdle?: boolean;
  paused?: boolean;
  batchTotal?: number;
  batchDone?: number;
}

export interface CircuitBreakerSnapshot {
  tripped: boolean;
  consecutiveFailures: number;
  cooldownRemainingSecs: number;
  lastError: string | null;
  lastEngine: string | null;
}

export interface OcrDayQualityStats {
  dayKey: string;
  totalFrames: number;
  textFrames: number;
  highConfFrames: number;
  upgradedFrames: number;
  lowConfFrames: number;
}

export interface SrAiHealthReport {
  offline: boolean;
  chat: ProbeSlotStatus;
  moments: ProbeSlotStatus;
  ocr: ProbeSlotStatus;
  ocrChain: OcrChainNodeStatus[];
  ocrQueue: OcrQueueStats;
  circuitBreaker: CircuitBreakerSnapshot;
  todayQuality?: OcrDayQualityStats;
  checkedAtMs: number;
}

export interface ProviderProbeResult {
  providerId: string;
  ok: boolean;
  latencyMs: number;
  modelTested: string | null;
  message: string;
}

export interface ReocrFrameResult {
  frame: SrFrameItem;
  engineUsed: string;
  engineLabel: string;
  confidence: number | null;
  degraded: boolean;
  elapsedMs: number;
  fallbackReason: string | null;
}

export interface DayGapItem {
  startMs: number;
  endMs: number;
  durationMs: number;
  kind: 'blank' | 'away' | 'mixed' | string;
}

export interface ManualBackfillDraft {
  startMs: number;
  endMs: number;
  stage: ScreenStage;
  manualTag: string | null;
  projectId: string | null;
  note: string;
  overlapAutoMs: number;
}

export interface ParseBackfillResult {
  dayKey: string;
  entries: ManualBackfillDraft[];
  parserMode: 'ai' | 'local' | string;
  modelLabel: string | null;
  warning: string | null;
}

export interface ApplyBackfillResult {
  createdIds: number[];
  insertedCount: number;
}

export interface UpdateManualSessionInput {
  sessionId: number;
  startMs?: number;
  endMs?: number;
  stage?: ScreenStage;
  projectId?: string | null;
  note?: string;
  manualTag?: string | null;
  conflictPolicy?: 'fill_gaps_only' | 'keep_both' | null;
}

export interface SrAiConversation {
  id: string;
  title: string;
  scopeKind: 'day' | 'week' | 'all' | string;
  scopeDayKey: string | null;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface SrAiSegmentRef {
  id: number;
  dayKey: string;
  startMs: number;
  endMs: number;
  title: string;
}

export interface SrAiEvidence {
  frames: SrFrameItem[];
  segments: SrAiSegmentRef[];
  totalFrames?: number;
  ambientFrames?: SrFrameItem[];
}

export interface SrAiMessage {
  id: number;
  convId: string;
  role: 'user' | 'assistant' | string;
  content: string;
  reasoning: string | null;
  evidence: SrAiEvidence;
  attachedSegment: SrAiSegmentRef | null;
  modelLabel: string | null;
  createdAt: number;
}

export type SrAiStreamEvent =
  | { type: 'start'; convId: string; userMsgId: number; model: string }
  | { type: 'evidence'; evidence: SrAiEvidence }
  | { type: 'reasoning'; text: string }
  | { type: 'delta'; text: string }
  | { type: 'done'; message: SrAiMessage; title: string }
  | { type: 'error'; message: string };

export interface LifeHighlightPill {
  kind: 'event' | 'schedule' | 'project' | string;
  label: string;
  timeLabel: string;
  count: number;
}

export interface LifeDayRow {
  dayKey: string;
  summary: string;
  recordedMs: number;
  focusPct: number;
  hourlyTicks: number[];
  highlights: LifeHighlightPill[];
  hasMdFile: boolean;
  mdRelPath: string;
  mdUpdatedAtMs: number | null;
  writtenBy: string | null;
}

export interface LifeProjectRow {
  id: string;
  name: string;
  color: string;
  groupName: string;
  daysCount: number;
  totalMs: number;
  lastDayKey: string;
  topApps: string[];
}

export interface LifeFileEntry {
  relPath: string;
  kind: 'daily' | 'memory' | string;
  bytes: number;
  updatedAtMs: number;
}

export interface LifeOverview {
  folderPath: string;
  daysWritten: number;
  totalRecordedDays: number;
  lastWrittenBy: string | null;
  lastWrittenAtMs: number | null;
  days: LifeDayRow[];
  projects: LifeProjectRow[];
  files: LifeFileEntry[];
}

export interface LifeFileContent {
  relPath: string;
  absPath: string;
  content: string;
  updatedAtMs: number;
  writtenBy: string | null;
}
