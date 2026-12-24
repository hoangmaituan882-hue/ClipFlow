// 屏幕时间核心阶段类型与简洁模式（Simple Mode）数据结构。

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

