// 灵动岛仪表盘、存储维护、动态切片、OCR 队列、AI 助手与 Life 手记模型。

import type { ScreenRecordMaintenanceRun, ScreenStage } from './simple';
import type { SrFrameItem } from './overviewAndFrames';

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

