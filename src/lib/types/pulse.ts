// 与 Rust 侧序列化结构一一对应（serde rename_all = camelCase）。

/* ───────────────────────── 时脉（Pulse Timeline）多轨遥测与 categories.json ───────────────────────── */

export interface PulseCollectConfig {
  enabled: boolean;
  activity: boolean;
  idle: boolean;
  cpuMem: boolean;
  gpuVram: boolean;
  netDisk: boolean;
  audioOut: boolean;
  audioIn: boolean;
  media: boolean;
  batteryPower: boolean;
  /** 2 秒原始遥测保留天数（0 = 不自动清理，按 D3 默认 0，P2-03） */
  rawRetentionDays?: number;
}

export interface PulseRetentionPreview {
  retentionDays: number;
  cutoffMs: number;
  telemetrySamples: number;
  mediaSpans: number;
  oldestAffectedTsMs: number | null;
  newestAffectedTsMs: number | null;
}

export interface PulseCategoryDef {
  id: string;
  name: string;
  parent_id?: string | null;
  color?: string | null;
}

export interface PulseCategoryRule {
  exe?: string | null;
  domain?: string | null;
  title_contains?: string | null;
  category_id: string;
}

export interface PulseCategoriesFile {
  version: number;
  categories: PulseCategoryDef[];
  rules: PulseCategoryRule[];
}

export interface PulseCategoriesDocument {
  path: string;
  rawJson: string;
  data: PulseCategoriesFile;
}

export interface PulseAppInfo {
  id: number;
  exeKey: string;
  displayName: string;
  iconRelPath: string | null;
  dominantColor: string | null;
}

export interface PulseActivitySpan {
  id: number;
  startMs: number;
  endMs: number;
  appId: number | null;
  title: string;
  domain: string | null;
  isAway: boolean;
}

export interface PulseMediaSpan {
  id: number;
  startMs: number;
  endMs: number;
  title: string;
  artist: string;
  album: string;
  appId: string;
}

export interface PulseMetricPoint {
  tsMs: number;
  endMs: number;
  cpuPct: number | null;
  cpuMax: number | null;
  memUsedMb: number | null;
  memMaxMb: number | null;
  gpuPct: number | null;
  gpuMax: number | null;
  vramUsedMb: number | null;
  vramMaxMb: number | null;
  netRxMbps: number | null;
  netRxMax: number | null;
  netTxMbps: number | null;
  netTxMax: number | null;
  diskReadMbps: number | null;
  diskReadMax: number | null;
  diskWriteMbps: number | null;
  diskWriteMax: number | null;
  audioOutPct: number | null;
  audioOutMax: number | null;
  audioInPct: number | null;
  audioInMax: number | null;
  batteryPct: number | null;
  powerState: 'ac' | 'charging' | 'battery' | string | null;
  sampleMs: number;
}

export interface PulseOverviewBin {
  startMs: number;
  endMs: number;
  cpuPct: number | null;
  hasActivity: boolean;
}

export interface PulseRangeSnapshot {
  startMs: number;
  endMs: number;
  bucketMs: number;
  totalRawSamples: number;
  gpuName: string | null;
  memTotalMb: number | null;
  vramTotalMb: number | null;
  apps: PulseAppInfo[];
  activities: PulseActivitySpan[];
  mediaSpans: PulseMediaSpan[];
  samples: PulseMetricPoint[];
  overview: PulseOverviewBin[];
  recordedDays: string[];
}

export interface ProcessBreakdown {
  pid: number;
  workingSetBytes: number | null;
  privateBytes: number | null;
}

export interface OcrEngineBreakdown {
  kind: 'rapid' | 'paddle' | string;
  running: boolean;
  pid: number | null;
  workingSetBytes: number | null;
  privateBytes: number | null;
  idleSecs: number | null;
  autoReleaseSecs: number;
}

export interface WebviewSharedBreakdown {
  pid: number;
  kind: 'browser' | 'gpu' | 'utility' | 'renderer' | 'plugin' | 'ppapi' | 'other' | string;
  workingSetBytes: number | null;
  privateBytes: number | null;
}

export interface WindowMemoryBreakdown {
  label: string;
  role: string;
  reason: string;
  visible: boolean;
  lowMemory: boolean;
  releaseLeftSecs: number | null;
  rendererPid: number | null;
  workingSetBytes: number | null;
  privateBytes: number | null;
  sharedRenderer: boolean;
  sharedWith: string[];
}

export interface MemorySnapshot {
  sampledAtMs: number;
  totalWorkingSetBytes: number | null;
  totalPrivateBytes: number | null;
  processCount: number;
  webviewAttributionSupported: boolean;
  mainProcess: ProcessBreakdown;
  ocrEngines: OcrEngineBreakdown[];
  webviewShared: WebviewSharedBreakdown[];
  windows: WindowMemoryBreakdown[];
}

export interface ReclaimResult {
  ocrReleased: boolean;
  windowsDestroyed: number;
  snapshot: MemorySnapshot;
}
