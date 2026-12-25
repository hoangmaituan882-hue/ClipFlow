// 专注计时器与屏幕时间联动复盘类型定义（与 Rust focus::model serde camelCase 严格对齐）。

export type FocusDisplayMode = 'auto' | 'floating' | 'island' | 'none';
export type FocusFullscreenPolicy = 'auto' | 'always_on_top' | 'hide';
export type FocusArchetype = 'study' | 'work' | 'game' | 'custom';
export type FocusMode = 'countdown' | 'stopwatch';
export type FocusStatus = 'idle' | 'running' | 'paused' | 'auto_paused';
export type FocusRuleMatchKind = 'app' | 'domain' | 'title' | 'keyword';
export type FocusRuleVerdict = 'aligned' | 'neutral' | 'distract';

export interface FocusSettings {
  displayMode: FocusDisplayMode;
  fullscreenPolicy: FocusFullscreenPolicy;
  clickThroughInFullscreen: boolean;
  defaultStaticPauseSecs: number;
  soundEnabled: boolean;
  widgetX?: number | null;
  widgetY?: number | null;
  widgetMonitor?: string | null;
}

export interface FocusCategory {
  id: string;
  parentId: string | null;
  name: string;
  icon: string;
  color: string;
  archetype: FocusArchetype;
  defaultMode: FocusMode;
  defaultDurationMs: number;
  autoPauseStaticMs: number;
  audioKeepsAlive: boolean;
  fullscreenPolicy: FocusFullscreenPolicy;
  sortOrder: number;
  builtin: boolean;
  archived: boolean;
}

export interface FocusCategoryInput {
  id?: string | null;
  parentId?: string | null;
  name: string;
  icon?: string | null;
  color?: string | null;
  archetype?: FocusArchetype | null;
  defaultMode?: FocusMode | null;
  defaultDurationMs?: number | null;
  autoPauseStaticMs?: number | null;
  audioKeepsAlive?: boolean | null;
  fullscreenPolicy?: FocusFullscreenPolicy | null;
  archived?: boolean | null;
}

export interface FocusCategoryRule {
  id: number;
  categoryId: string;
  matchKind: FocusRuleMatchKind;
  pattern: string;
  verdict: FocusRuleVerdict;
  priority: number;
  enabled: boolean;
  builtin: boolean;
}

export interface FocusCategoryRuleInput {
  id?: number | null;
  categoryId: string;
  matchKind: FocusRuleMatchKind;
  pattern: string;
  verdict: FocusRuleVerdict;
  priority?: number | null;
  enabled?: boolean | null;
}

export interface FocusStartInput {
  mode: FocusMode;
  targetMs?: number | null;
  categoryId?: string | null;
  subcategoryId?: string | null;
  taskTitle?: string | null;
  autoPauseStaticMs?: number | null;
  audioKeepsAlive?: boolean | null;
  autoCompleteAtZero?: boolean | null;
}

export interface FocusAutoPauseUndo {
  spanId: number;
  undoToken: string;
  frozenSinceMs: number;
  triggeredAtMs: number;
  retroMs: number;
  /** 触发原因：'auto_static_5m' | 'screen_locked' | 'system_sleep' | 'app_restart' | string */
  reason: string;
}

export interface FocusTimerSnapshot {
  active: boolean;
  sessionId: string | null;
  status: FocusStatus;
  mode: FocusMode;
  categoryId: string | null;
  subcategoryId: string | null;
  categoryName: string | null;
  subcategoryName: string | null;
  categoryColor: string;
  taskTitle: string;
  startedAtMs: number;
  targetMs: number | null;
  netFocusMs: number;
  runningSinceMs: number | null;
  baseFocusMs: number;
  overtime: boolean;
  distracted: boolean;
  currentDistractApp: string | null;
  autoPausePendingUndo: FocusAutoPauseUndo | null;
  trackingSupported: boolean;
  screenRecordEnabled: boolean;
  captureEnabled: boolean;
  widgetVisible: boolean;
  widgetPoppedOut: boolean;
}

export interface FocusTimelineSegment {
  startMs: number;
  endMs: number;
  kind: 'focus' | 'distract' | 'manual_pause' | 'auto_pause';
  spanId: number | null;
  undoToken: string | null;
  appName: string | null;
  title: string | null;
  domain: string | null;
  exeKey: string | null;
}

export interface FocusAwayAppItem {
  key: string;
  exeKey: string;
  displayName: string;
  domain: string | null;
  sampleTitle: string | null;
  totalMs: number;
  visitCount: number;
  maxSingleMs: number;
  isRecurring: boolean;
}

export interface FocusStayedScreenItem {
  appName: string;
  exeKey: string;
  title: string;
  domain: string | null;
  contiguousMs: number;
  totalMs: number;
  dwellStartMs: number;
  dwellEndMs: number;
  frameId: number | null;
  fileRev: number | null;
  isPrivate: boolean;
}

export interface FocusReviewReport {
  sessionId: string;
  status: string;
  mode: FocusMode;
  categoryId: string | null;
  subcategoryId: string | null;
  categoryName: string | null;
  subcategoryName: string | null;
  categoryColor: string;
  taskTitle: string;
  startedAtMs: number;
  endedAtMs: number | null;
  targetMs: number | null;
  netFocusMs: number;
  focusedMs: number;
  distractedMs: number;
  pausedMs: number;
  autoPausedMs: number;
  focusRate: number;
  autoPauseCount: number;
  dataSource: 'screen_record' | 'focus_light_tracker' | 'none';
  captureEnabled: boolean;
  timeline: FocusTimelineSegment[];
  awayApps: FocusAwayAppItem[];
  stayedScreens: FocusStayedScreenItem[];
}

export interface FocusFinishResult {
  sessionId: string;
  saved: boolean;
  discardedShort: boolean;
  review: FocusReviewReport | null;
}

export interface FocusSessionSummary {
  id: string;
  categoryId: string | null;
  subcategoryId: string | null;
  categoryName: string | null;
  subcategoryName: string | null;
  categoryColor: string;
  taskTitle: string;
  mode: FocusMode;
  status: string;
  startedAtMs: number;
  endedAtMs: number | null;
  netFocusMs: number;
  distractedMs: number;
  pausedMs: number;
  focusRate: number;
}

export interface FocusRecentPreset {
  categoryId: string | null;
  subcategoryId: string | null;
  categoryName: string | null;
  subcategoryName: string | null;
  categoryColor: string;
  taskTitle: string;
  mode: FocusMode;
  targetMs: number | null;
}

export interface FocusRecurringDistractor {
  key: string;
  exeKey: string;
  displayName: string;
  domain: string | null;
  totalMs: number;
  totalVisits: number;
  sessionCount: number;
  totalSessions: number;
  peakHourRange: string | null;
}

export interface FocusSubcategoryTotalItem {
  id: string | null;
  name: string;
  totalFocusMs: number;
  sessionCount: number;
}

export interface FocusCategoryTotalItem {
  id: string | null;
  name: string;
  color: string;
  totalFocusMs: number;
  sessionCount: number;
  subcategories: FocusSubcategoryTotalItem[];
}

export interface FocusInsightsReport {
  days: number;
  totalSessions: number;
  totalNetFocusMs: number;
  totalDistractedMs: number;
  totalPausedMs: number;
  avgFocusRate: number;
  topDistractors: FocusRecurringDistractor[];
  categoryBreakdown: FocusCategoryTotalItem[];
}

export type ToolLaunchActionId =
  | 'capture-delayed'
  | 'pin-clipboard'
  | 'pin-restore'
  | 'pin-release-through'
  | 'input-translate'
  | 'ai';
