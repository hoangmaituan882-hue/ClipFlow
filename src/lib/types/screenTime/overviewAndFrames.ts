// 日/周/月概览、应用档案、规则、帧库与动态事件模型。

import type { ScreenStage } from './simple';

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

