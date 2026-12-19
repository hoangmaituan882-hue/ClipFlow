// 与 Rust 侧序列化结构一一对应（serde rename_all = camelCase）。

export interface PhysicalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MonitorInfo {
  id: number;
  name: string;
  bounds: PhysicalRect;
  workArea: PhysicalRect;
  scaleFactor: number;
  isPrimary: boolean;
}

export interface WindowInfo {
  handle: number;
  bounds: PhysicalRect;
  zOrder: number;
  title: string;
  appName: string;
  processId: number;
  /** 子控件矩形：截图开始时（遮罩出现之前）快照的 */
  children: PhysicalRect[];
}

// ───────────────────────── 设置 ─────────────────────────

export interface Settings {
  version: number;
  general: {
    language: string;
    autoStart: boolean;
    closeToTray: boolean;
    offlineMode: boolean;
  };
  appearance: {
    theme: 'system' | 'light' | 'dark';
    glassEffect: 'auto' | 'on' | 'off';
  };
  hotkeys: {
    capture: string;
    longshot: string;
    ocr: string;
    clipboard: string;
    translate: string;
    instant: string;
    ai: string;
    pinClipboard: string;
    inputTranslate: string;
    notesManager: string;
    notesNew: string;
    notesToggleDeck: string;
    notesOpenLast: string;
    islandAsk: string;
    screenTime: string;
    screenTimeResume: string;
  };
  capture: CaptureSettings;
  longshot: {
    scrollDebounceMs: number;
    maxHeight: number;
    detectFixedHeader: boolean;
  };
  ocr: {
    engine: 'rapid' | 'paddle' | 'siliconflow' | 'system';
    siliconflowModel: string;
    siliconflowBaseUrl: string;
    idleTimeoutMinutes: number;
    keepLineBreaks: boolean;
    /** 识别完自动复制到剪贴板 */
    autoCopy: boolean;
  };
  translate: {
    targetLanguage: string;
    /** 全部翻译源及顺序，排第一的可用源是默认源 */
    providers: { id: ProviderId; enabled: boolean }[];
    /** 用户自己添加的翻译（内置里没有的） */
    custom: CustomTranslator[];
    showAllProviders: boolean;
    /** 截图原位翻译用的翻译源：auto = 按顺序 */
    regionProvider: string;
    /** 截图原位翻译后在选区旁边并排显示原图对照（默认开，翻译条上关掉后记住） */
    regionCompare: boolean;
    customBaseUrl: string;
    customModel: string;
    popup: PopupStyle;
    speech: { rate: number; pitch: number; voices: Record<string, string> };
    selection: {
      showButton: boolean;
      buttonPosition: 'bottomRight' | 'topRight' | 'bottomLeft' | 'topLeft';
      buttonFollow: 'cursor' | 'text';
      /** 划词按钮的样子 */
      buttonStyle: 'liquid' | 'frosted' | 'solid' | 'dot' | 'custom';
      /** 自定义玻璃（样式选"自定义"时用） */
      glass: GlassTuning;
      /** 纯色圆点的配色（样式选"纯色"时用） */
      solid: SolidDot;
      /** 小圆点的颜色和白边（样式选"小圆点"时用） */
      plainDot: PlainDot;
      /** 选中系统语言的文字时不弹按钮 */
      skipSystemLanguage: boolean;
      /** 选中这些语言的文字时不弹按钮 */
      skipLanguages: string[];
      /** 划词按钮圆点的直径（逻辑像素） */
      buttonSize: number;
      modifier: 'none' | 'alt' | 'ctrl';
    };
  };
  network: {
    proxyMode: 'system' | 'none' | 'custom';
    proxyUrl: string;
  };
  ai: AiSettings;
  clipboard: {
    enabled: boolean;
    panelStyle: 'bottom' | 'yabbistir' | 'vertical';
    /** 面板毛玻璃 */
    panelBlur: boolean;
    /** 底部样式贴边：直角、紧贴屏幕底部 */
    panelDocked: boolean;
    /** 底部样式盖在程序坞上面、贴着屏幕最底下（macOS） */
    panelOverDock: boolean;
    /** 面板弹出 / 收起的动画 */
    panelAnimation: boolean;
    /** 剪贴板面板内存策略：idle_5m（默认空闲 5 分钟释放）| release_on_close（关闭即释放）| keep_alive（常驻） */
    panelMemoryMode?: 'idle_5m' | 'release_on_close' | 'keep_alive' | string;
    /** 按住 Shift 的悬浮预览多大 */
    peekSize: 'small' | 'medium' | 'large';
    /** 卡片条滚轮的手感：smooth = 带惯性的新手感，classic = 原来那种 */
    scrollFeel: 'smooth' | 'classic';
    /** 面板里点一下就粘贴（默认双击粘贴） */
    singleClickPaste: boolean;
    maxTextMb: number;
    maxImageMb: number;
    respectPrivacyFlag: boolean;
    useBlacklist: boolean;
    blacklist: string[];
    retentionDays: number;
    retentionMaxItems: number;
    /** 读「信息」里 iPhone 转发来的短信，认出验证码自动复制（macOS） */
    smsCodes: boolean;
    /** 剪贴板里的验证码打码显示（鼠标放到眼睛图标上才显示） */
    otpMask: boolean;
    /** 验证码在剪贴板历史里留多久（秒），0 = 不删 */
    otpExpireSecs: number;
    /** 邮箱验证码：用 IMAP 连邮箱读新邮件里的验证码（密码不在这里，另存在加密的密钥表里） */
    mailCodes: MailCodeSettings;
    /** 智能推荐交给 AI 模型挑（关掉 = 只在本机按词打分） */
    smartAi: boolean;
    /** 智能推荐用的模型（"服务商 id/模型"），空 = 跟 AI 对话的默认模型 */
    smartModel: string;
    /** 智能推荐水珠的颜色：warm | ocean | pearl | mint | violet */
    orbColor: string;
  };
  sync: SyncSettings;
  /** 给 AI 工具用的 MCP 服务 */
  mcp: { enabled: boolean; port: number; allowWrite: boolean; allowScreenMemory?: boolean };
  record: RecordSettings;
  update: {
    /** 自动检查更新（启动后一次，之后每 6 小时） */
    autoCheck: boolean;
    /** cn = 国内（Gitee），global = 国外（GitHub） */
    channel: 'cn' | 'global';
    /** 点了"不显示更新提示"的版本 */
    skippedVersion: string;
  };
  storage: {
    /** 自动清理多少天以前的：0 = 不自动清理 */
    autoCleanDays: number;
    autoCleanTargets: StorageTarget[];
  };
  notes: NotesSettings;
  inputStats: InputStatsSettings;
  island: IslandSettings;
  screenRecord: ScreenRecordSettings;
}

export type IslandStyle = 'attached' | 'floating';
export type IslandSizeMode = 'auto' | 'compact' | 'standard' | 'large';
export type WeatherUnit = 'c' | 'f';
export type WeatherCardSize = 'compact' | 'medium' | 'tall';

export interface WeatherCity {
  name: string;
  latitude: number;
  longitude: number;
  locationId: string;
  countryCode: string;
  timeZone: string;
}

export interface WeatherPlace {
  name: string;
  subtitle: string;
  city: WeatherCity;
  kind: 'city' | 'county' | 'street' | 'town' | 'abroad' | string;
}

export interface WeatherHourPoint {
  time: string;
  temperature: number | null;
  feelsLike: number | null;
  code: number | null;
  rainProb: number | null;
  precipMm: number | null;
  windKmh: number | null;
  windDirDeg: number | null;
  humidity: number | null;
  uv: number | null;
}

export interface WeatherDayPoint {
  date: string;
  code: number | null;
  nightCode: number | null;
  highC: number | null;
  lowC: number | null;
  rainProb: number | null;
  sunrise: string | null;
  sunset: string | null;
  uvMax: number | null;
  windMaxKmh: number | null;
  windDirDeg: number | null;
  humidity: number | null;
}

export interface WeatherMinutePoint {
  time: string;
  precip: number;
  spanMinutes: number;
}

export interface WeatherAir {
  aqi: number | null;
  standard: 'cn-mee' | 'us-aqi' | string;
  level: number;
  pm25: number | null;
  pm10: number | null;
  primary: string | null;
  advice: string | null;
}

export interface WeatherWarning {
  id: string;
  title: string;
  level: 'blue' | 'yellow' | 'orange' | 'red' | string;
  text: string;
  instruction: string;
}

export interface WeatherSnapshot {
  city: WeatherCity;
  isAuto: boolean;
  displayName: string;
  displayParent: string;
  timeZone: string;
  utcOffsetSecs: number;
  fetchedAtMs: number;
  sourceId: string;
  sourceName: string;
  stale: boolean;
  offlineError: string | null;
  temperature: number | null;
  feelsLike: number | null;
  humidity: number | null;
  weatherCode: number | null;
  isDay: boolean;
  windKmh: number | null;
  windDirDeg: number | null;
  windDir: string | null;
  windScale: number | null;
  pressureHpa: number | null;
  visibilityKm: number | null;
  uv: number | null;
  summary: string | null;
  minuteSummary: string | null;
  minutes: WeatherMinutePoint[];
  hours: WeatherHourPoint[];
  days: WeatherDayPoint[];
  air: WeatherAir | null;
  warnings: WeatherWarning[];
}

export interface WeatherAlertPayload {
  kind: 'rain' | 'warning' | string;
  level: 'blue' | 'yellow' | 'orange' | 'red' | string;
  title: string;
  body: string;
  city: string;
}

export interface IslandControlsSnapshot {
  wifiEnabled: boolean;
  wifiConnected: boolean;
  wifiSsid: string | null;
  bluetoothEnabled: boolean;
  bluetoothConnectedNames: string[];
  dndEnabled: boolean;
  batterySaver: boolean;
  brightness: number;
  brightnessSupported: boolean;
  volume: number;
  muted: boolean;
  micMuted: boolean | null;
  keepAwake: boolean;
}

export interface WifiNetwork {
  ssid: string;
  signal: number;
  security: 'open' | 'wep' | 'wpa' | 'wpa2' | 'wpa3' | 'owe' | 'enterprise' | 'other' | string;
  connected: boolean;
  saved: boolean;
}

export interface WifiNetworkList {
  networks: WifiNetwork[];
  locationDenied: boolean;
}

export interface BtDevice {
  id: string;
  name: string;
  kind: 'audio' | 'phone' | 'computer' | 'keyboard' | 'mouse' | 'gamepad' | 'wearable' | 'other' | string;
  connected: boolean;
  battery: number | null;
  canConnect: boolean;
}

export interface AudioAppSession {
  appId: string;
  name: string;
  processName: string;
  icon: string | null;
  volume: number;
  muted: boolean;
  active: boolean;
  peak: number;
  isSystem: boolean;
  sessionCount: number;
}

export interface MixerAppPeak {
  appId: string;
  peak: number;
  active: boolean;
}

export interface MixerPeaksPayload {
  peaks: MixerAppPeak[];
  sessionsChanged: boolean;
}

export interface ToolbarApp {
  handle: number;
  name: string;
  icon: string | null;
  active: boolean;
}

export interface IslandSettings {
  enabled: boolean;
  toolbarEnabled: boolean;
  /** 外形：attached 贴住屏幕顶边（带凹形肩部） | floating 顶边下方悬浮全圆角胶囊 */
  style: IslandStyle;
  /** 尺寸模式：auto 按屏幕与内容自适应 | compact 紧凑 | standard 标准 | large 宽大 */
  sizeMode: IslandSizeMode;
  /** 液态毛玻璃材质（半透明深底 + 细高光描边） */
  glass: boolean;
  /** 播放音乐且匹配到同步歌词时，收起态显示细长歌词胶囊 */
  lyricPill: boolean;
  /** 启用的小组件及顺序：calendar | weather | bento | shelf | focus | system | year | input */
  widgets: string[];
  hideInFullscreen: boolean;
  mondayFirst: boolean;
  /** 自动显示正在播放的媒体卡片与声波 */
  showMedia: boolean;
  /** 调节音量、连接蓝牙耳机 / 键鼠时弹出临时胶囊 */
  showHud: boolean;
  /** 拦截 Windows 原生音量弹出条（交由灵动岛统一显示） */
  hideSystemVolumeOsd?: boolean;
  /** 复制新内容时弹出缩略图 / 文字预览 */
  showCopy: boolean;
  /** 把截图、识字、验证码等通知改从灵动岛弹出 */
  replaceToasts: boolean;
  /** 收起态空闲时显示简洁天气图标与温度 */
  weatherCompact: boolean;
  /** 未来 2 小时即将降水时在灵动岛弹出一次短临降雨/降雪提醒 */
  weatherRainAlerts: boolean;
  /** 当前城市发布新气象预警时弹出分级预警横幅 */
  weatherWarnings: boolean;
  /** 温度单位：c 摄氏 | f 华氏 */
  weatherUnit: WeatherUnit;
  /** 天气卡片默认展开尺寸：compact 横卡 | medium 中卡 | tall 纵卡 */
  weatherCardSize: WeatherCardSize;
  /** 已保存的城市列表（最多 10 个） */
  weatherCities: WeatherCity[];
  /** 当前选中城市索引：-1 = 自动定位，0..N = 已保存城市 */
  weatherSelected: number;
}

export interface IslandHoverPayload {
  inside: boolean;
  x: number;
  y: number;
}

export interface MediaSnapshot {
  active: boolean;
  title: string;
  artist: string;
  album: string;
  appId: string;
  playing: boolean;
  positionMs: number;
  durationMs: number;
  updatedAtMs: number;
  canPrev: boolean;
  canNext: boolean;
  artKey: string;
  hasArt: boolean;
}

export interface IslandVolumePayload {
  level: number;
  muted: boolean;
}

export interface IslandAudioLevelPayload {
  peak: number;
}

export type IslandDeviceKind =
  | 'headphones'
  | 'speaker'
  | 'keyboard'
  | 'mouse'
  | 'gamepad'
  | 'phone'
  | 'computer'
  | 'other';

export interface IslandDevicePayload {
  name: string;
  kind: IslandDeviceKind;
  connected: boolean;
  battery: number | null;
}

export interface IslandNoticePayload {
  kind: 'info' | 'success' | 'error';
  message: string;
}

export interface IslandPowerPayload {
  charging: boolean;
  batteryPct: number;
  lowBattery: boolean;
}

export interface IslandSystemSnapshot {
  cpuPct: number;
  memPct: number;
  memUsedMb: number;
  memTotalMb: number;
  hasBattery: boolean;
  batteryPct: number | null;
  charging: boolean;
  uptimeSecs: number;
  volume: number;
  muted: boolean;
  netDownBps: number;
  netUpBps: number;
  micMuted: boolean | null;
  keepAwake: boolean;
}

export interface LyricLine {
  timeMs: number;
  text: string;
}

export interface LyricsData {
  synced: LyricLine[];
  plain: string | null;
  instrumental: boolean;
}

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

export type NotePresetColor = 'yellow' | 'coral' | 'green' | 'blue' | 'purple';
/** 预设色名或自定义 `#RRGGBB` 十六进制颜色 */
export type NoteColor = NotePresetColor | (string & {});
export type NoteStatus = 'active' | 'archived';
export type NoteFontStyle =
  | 'yozai'
  | 'wenkai'
  | 'clawd-mono'
  | 'pinru'
  | 'allseto'
  | 'zhushi'
  | 'sans'
  | 'custom';
export type NoteDockEdge = 'right' | 'left' | 'bottom';
export type NoteDockStyle = 'dots' | 'stack';
export type NoteManagerLayout = 'shelf' | 'classic';
export type NoteFolderColor = 'coral' | 'blue' | 'rose' | 'yellow' | 'green' | 'purple' | 'slate' | (string & {});
export type NotesExportFormat = 'markdown' | 'text' | 'single' | 'stickies';

export interface NoteFolder {
  id: string;
  name: string;
  color: NoteFolderColor;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface NewFolderInput {
  name: string;
  color?: NoteFolderColor;
}

export interface UpdateFolderInput {
  id: string;
  name?: string;
  color?: NoteFolderColor;
}

export interface NotesSettings {
  enabled: boolean;
  dockEdge: NoteDockEdge;
  dockStyle: NoteDockStyle;
  fontStyle: NoteFontStyle;
  customFont: string;
  fontSize: number;
  fontWeight: number;
  defaultColor: NoteColor;
  defaultAppearance?: NoteAppearance | null;
  defaultNoteFont?: string;
  customPalette: string[];
  markdownPreview: boolean;
  cloudSync: boolean;
  notesFolder: string;
  hideInFullscreen: boolean;
  excludeFromCapture: boolean;
  dockYRatio: number;
  reminderSound: boolean;
  voiceAutoTranscribe: boolean;
  voiceAsrBaseUrl: string;
  voiceAsrModel: string;
  managerLayout?: NoteManagerLayout;
}

export interface VoiceTranscribeResult {
  text: string;
  model: string;
  provider: string;
}

export interface NoteDesktopStack {
  id: string;
  title: string;
  sourceFolderId: string | null;
  noteIds: string[];
  activeIndex: number;
  alwaysOnTop: boolean;
  contentMode: 'full' | 'todos' | 'next';
  updatedAt: number;
}

export interface CreateNoteStackInput {
  title?: string;
  sourceFolderId?: string | null;
  noteIds?: string[];
  activeIndex?: number;
  alwaysOnTop?: boolean;
  contentMode?: 'full' | 'todos' | 'next';
}

export interface UpdateNoteStackInput {
  id: string;
  title?: string;
  sourceFolderId?: string | null;
  noteIds?: string[];
  activeIndex?: number;
  alwaysOnTop?: boolean;
  contentMode?: 'full' | 'todos' | 'next';
  rememberWindow?: boolean;
}

export type NoteCollectorMode = 'paragraph' | 'quote' | 'todo';

export interface NoteCollectorState {
  active: boolean;
  noteId: string;
  noteTitle: string;
  mode: NoteCollectorMode;
  count: number;
  canUndo: boolean;
}

export interface SetNoteTodoInput {
  noteId: string;
  originalLineIndex: number;
  inlineIndex?: number;
  expectedRevision: number;
  expectedLineText: string;
  checked: boolean;
}

export type NoteStickerFrame = 'none' | 'polaroid' | 'circle';

export interface CustomStickerAsset {
  assetId: string;
  relPath: string;
  width: number;
  height: number;
}

export interface NoteCutoutStatus {
  modelReady: boolean;
  runtimeReady: boolean;
  downloading: boolean;
  modelSizeBytes: number;
}

export interface NoteSourceFrame {
  frameId: number;
  tsMs: number;
  appName: string;
  relPath?: string;
}

export interface NoteStickerConfig {
  source: 'builtin' | 'asset';
  assetId: string;
  anchor: 'tl' | 'tr' | 'bl' | 'br';
  offsetX: number;
  offsetY: number;
  scale: number;
  rotation: number;
  opacity: number;
  outline: boolean;
  textHalo: boolean;
  frame?: NoteStickerFrame;
}

export interface NoteAppearance {
  version: 1;
  paper?: { pattern: 'plain' | 'grid' | 'ruled' | 'dots' | 'fiber'; intensity: number };
  typography?: { fontSize?: number; fontWeight?: number; lineHeight?: number; inkColor?: string; inkMode?: 'auto' | 'custom' };
  sticker?: NoteStickerConfig | null;
  contextApps?: string[];
  sourceFrame?: NoteSourceFrame | null;
}

export interface NoteItem {
  revision: number;
  appearance?: NoteAppearance;
  id: string;
  title: string;
  body: string;
  color: NoteColor;
  font: string;
  status: NoteStatus;
  sortOrder: number;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  folderId?: string | null;
}

export interface NoteQuery {
  status?: 'all' | 'active' | 'archived';
  keyword?: string;
  folderId?: string;
}

export interface NoteStats {
  total: number;
  active: number;
  archived: number;
}

export interface NewNoteInput {
  appearance?: NoteAppearance;
  title?: string;
  body?: string;
  color?: NoteColor;
  font?: string;
  folderId?: string | null;
  insertTop?: boolean;
}

export interface UpdateNoteInput {
  expectedRevision?: number;
  appearance?: NoteAppearance;
  id: string;
  title?: string;
  body?: string;
  color?: NoteColor;
  font?: string;
  pinned?: boolean;
}

export interface NoteImportResult {
  imported: number;
  updated: number;
  skipped: number;
  ids: string[];
}

export type NoteTriggerKind = 'clock' | 'countdown' | 'pomodoro' | 'app';
export type NoteTriggerStatus = 'armed' | 'fired' | 'snoozed' | 'done' | 'dismissed';

export interface NoteTrigger {
  id: string;
  noteId: string;
  tokenKey: string;
  rawToken: string;
  linePreview: string;
  kind: NoteTriggerKind;
  fireAtMs: number | null;
  durationMs: number | null;
  remainingMs: number | null;
  paused: boolean;
  appKey: string | null;
  appLabel: string | null;
  appArmedAfterLeave: boolean;
  status: NoteTriggerStatus;
  firedAtMs: number | null;
  updatedAt: number;
}

export interface NoteTriggerSpec {
  tokenKey: string;
  rawToken: string;
  linePreview: string;
  kind: NoteTriggerKind;
  fireAtMs: number | null;
  durationMs: number | null;
  appKey: string | null;
  appLabel: string | null;
}

export interface NoteTriggerFiredPayload {
  trigger: NoteTrigger;
  target: 'widget' | 'deck';
  targetLabel: string | null;
  playSound: boolean;
}

export interface KnownAppEntry {
  appKey: string;
  displayName: string;
  aliases: string;
  lastSeenAt: number;
}

export interface LogicalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DeckHoverPayload {
  inside: boolean;
  x: number;
  y: number;
}

export interface LaunchOrigin {
  x: number;
  y: number;
  width: number;
  height: number;
  inDeck?: boolean;
}

export interface DeckDockHoverPayload {
  active: boolean;
  noteId: string;
  color: NoteColor;
  y: number;
  edge: NoteDockEdge;
}

export interface DeckPulsePayload {
  color: NoteColor;
}

export type EditorMotionPhase =
  | 'morph-prep'
  | 'morph-in'
  | 'pop-prep'
  | 'pop-in'
  | 'tear-off'
  | 'dragging'
  | 'dock-hover'
  | 'dock-leave'
  | 'settle'
  | 'morph-out'
  | 'focus-pulse';

export interface EditorMotionPayload {
  targetLabel?: string;
  phase: EditorMotionPhase;
  scaleX: number;
  scaleY: number;
  durationMs: number;
  tiltDeg: number;
  originRight: boolean;
  edge: NoteDockEdge;
}

/** 设置 → 存储里能清理的几类 */
export type StorageTarget = 'clipboard' | 'screenshots' | 'ocr' | 'logs';
export interface StorageUsage {
  key: StorageTarget;
  bytes: number;
  /** 记录条数（日志是文件数） */
  count: number;
}
export interface CleanResult {
  removed: number;
  freedBytes: number;
}

export interface UpdateChanges {
  added: string[];
  fixed: string[];
  improved: string[];
}

export interface UpdateInfo {
  version: string;
  date: string | null;
  changes: UpdateChanges;
  changesEn: UpdateChanges | null;
  notes: string | null;
  size: number | null;
}

export interface UpdateStatus {
  current: string;
  checking: boolean;
  lastCheck: number | null;
  error: string | null;
  available: UpdateInfo | null;
  stage: 'downloading' | 'verifying' | 'installing' | 'ready' | null;
  progress: number | null;
}

/** 多端同步（规格 09）。密码不在这里（在 Rust 那边加密保存）。 */
export interface SyncSettings {
  /** 空 = 计算机名 */
  deviceName: string;
  lanEnabled: boolean;
  lanPort: number;
  webEnabled: boolean;
  webdavEnabled: boolean;
  webdavUrl: string;
  webdavUser: string;
  webdavFolder: string;
  webdavInterval: number;
  sendImages: boolean;
  maxImageMb: number;
  autoWrite: boolean;
}

export interface SyncPeer {
  deviceId: string;
  name: string;
  platform: string;
  kind: 'desktop' | 'web';
  role: 'member' | 'host';
  address: string | null;
  code: string | null;
  lastSeen: number | null;
  createdAt: number;
  online: boolean;
}

export interface SyncPairRequest {
  id: string;
  name: string;
  platform: string;
  kind: 'desktop' | 'web';
  /** 电脑之间配对的 4 位核对数字 */
  sas: string | null;
  address: string;
}

export interface SyncStatus {
  deviceId: string;
  deviceName: string;
  defaultName: string;
  platform: string;
  code: string;
  lanMode: 'off' | 'host' | 'member';
  lanError: string | null;
  port: number | null;
  urls: string[];
  members: SyncPeer[];
  host: SyncPeer | null;
  hostStatus: { online: boolean; address: string | null; error: string | null } | null;
  pending: SyncPairRequest[];
  join: { phase: '' | 'idle' | 'searching' | 'waiting' | 'done' | 'error'; sas: string | null; hostName: string | null; error: string | null };
  webdav: { configured: boolean; running: boolean; lastSync: number | null; error: string | null };
}

export interface DavDevice {
  deviceId: string;
  name: string;
  platform: string;
  lastSeen: number;
}

export interface PopupStyle {
  width: number;
  /** 0 = 自动 */
  height: number;
  fontSize: number;
  opacity: number;
  radius: number;
  showSource: boolean;
  /** 问 AI 时对话区怎么出来 */
  aiLayout: 'drawer' | 'side';
  drawerHeight: number;
  /** 毛玻璃 */
  blur: boolean;
}

/** 截图工具条最右边那一组里的按钮 */
export type TailAction = 'undo' | 'save' | 'pin' | 'cancel' | 'done';
export const TAIL_ACTIONS: TailAction[] = ['undo', 'save', 'pin', 'cancel', 'done'];
/** 中间那一组 */
export type MidAction = 'ocr' | 'translate' | 'qr' | 'table' | 'formula' | 'ai' | 'longshot' | 'gif' | 'video';
/** 中间那一组新装时的顺序（二维码、表格、公式在「识别」组里） */
export const MID_ACTIONS: string[] = ['ocr', 'translate', 'group:recognize', 'ai', 'longshot', 'record'];
/** 新装时的按钮组 */
export const DEFAULT_GROUPS = [{ id: 'recognize', name: '', items: ['qr', 'table', 'formula'] }];
/** 绘制工具 */
export type ToolId = 'rect' | 'ellipse' | 'arrow' | 'pen' | 'highlight' | 'counter' | 'mosaic' | 'text' | 'measure' | 'watermark' | 'template' | 'eraser';
export const TOOL_ORDER: ToolId[] = ['rect', 'ellipse', 'arrow', 'pen', 'highlight', 'counter', 'mosaic', 'text', 'measure', 'watermark', 'template', 'eraser'];

export interface FrameStyle {
  /** 'accent' = 跟随主题色，否则 #RRGGBB */
  color: string;
  width: number;
  /** corners = 只画四个角 */
  style: 'solid' | 'dashed' | 'dotted' | 'corners';
  radius: number;
  /** 四条边中间的拖柄：bar = 小圆条，halfBar = 半圆条（只露出框外的一半），dot = 小圆点（四个角一直是圆点） */
  handles: HandleStyle;
}

export type HandleStyle = 'bar' | 'halfBar' | 'dot';

export interface CaptureSettings {
  maskOpacity: number;
  ocrMaskOpacity: number;
  ocrInstant: boolean;
  instantAction: 'select' | 'copy' | 'save';
  instantCursor: boolean;
  gifFps: number;
  gifCursor: boolean;
  frame: FrameStyle;
  ocrFrame: FrameStyle;
  showMagnifier: boolean;
  colorFormat: 'hex' | 'rgb' | 'hsl';
  detectWindows: boolean;
  detectChildWindows: boolean;
  /** 窗口里的元素框到多细：block = 只框大块 | element = 连单元格、按钮都框 */
  elementLevel: 'block' | 'element';
  /** 截图时自动识别画面里的二维码 / 条码 */
  autoScanCodes: boolean;
  /** 识别出的表格 / 公式盖在原处之后原图怎么看：side = 摆在选区左边 | toggle = 小条上点按钮切换 */
  /** 录屏（录制准备）时选区框的拖柄，和截图的分开设 */
  recordHandles: HandleStyle;
  inplaceOriginal: 'side' | 'toggle';
  snapThreshold: number;
  rightClick: 'none' | 'exit' | 'cancelSelection';
  /** 截图工具条三组按钮各自的顺序：绘制工具、识字翻译那一组、最右边那一组 */
  toolbarTools: string[];
  /** 工具条上隐藏的按钮（设置里点图标切换） */
  toolbarHidden?: string[];
  /** 可以有按钮组（`group:组名`） */
  toolbarActions: string[];
  toolbarOrder: TailAction[];
  /** 按钮组：几个按钮合成工具条上的一个，点一下弹出二级工具条 */
  toolbarGroups?: { id: string; name: string; items: string[] }[];
  /** 截图工具条的样子：glass = 半透明玻璃条 | frosted = 磨砂玻璃 | flat = 扁平（不透明、不模糊） */
  toolbarStyle: 'glass' | 'frosted' | 'flat';
  finishAction: 'copy' | 'copyAndSave';
  saveToLibrary: boolean;
  saveDirectory: string | null;
  fileNameTemplate: string;
  imageFormat: 'png' | 'jpg';
  jpgQuality: number;
}

export interface VisualCapabilities {
  glass: boolean;
  backdrop: 'mica' | 'none';
  /** 系统是否支持主窗口材质（Windows 11+ 支持 Mica；Windows 10 为 false） */
  micaSupported?: boolean;
  /** macOS 浮动面板的背板是液态玻璃（否则是经典毛玻璃） */
  liquidGlass: boolean;
  darkMode: boolean;
  reducedMotion: boolean;
  transparencyEnabled: boolean;
  powerSaver: boolean;
}

export type HotkeyAction =
  | 'capture'
  | 'longshot'
  | 'ocr'
  | 'clipboard'
  | 'translate'
  | 'instant'
  | 'ai'
  | 'pinClipboard'
  | 'inputTranslate'
  | 'notesManager'
  | 'notesNew'
  | 'notesToggleDeck'
  | 'notesOpenLast'
  | 'islandAsk'
  | 'screenTime'
  | 'screenTimeResume';

export interface HotkeyStatus {
  action: HotkeyAction;
  accelerator: string;
  ok: boolean;
  error: string | null;
}

export interface SecretsStatus {
  deepl: string | null;
  openai: string | null;
  siliconflow: string | null;
}

export interface EngineStatus {
  rapid: boolean;
  rapidRunning: boolean;
  system: boolean;
  avx: boolean;
  /** PaddleOCR 已下载 */
  paddle: boolean;
  paddleDownload: PaddleDownload;
  /** 硅基流动云端 OCR：已配置密钥或已复用 AI 对话里的硅基流动密钥 */
  siliconflow: boolean;
  siliconflowFromAi: boolean;
  /** 本地公式识别：这台电脑能不能用、下载了没有、要下多少字节、下载进度 */
  latexSupported: boolean;
  latex: boolean;
  latexSize: number;
  latexDownload: PaddleDownload;
}

export interface SiliconFlowProbeResult {
  model: string;
  ok: boolean;
  latencyMs: number;
  preview: string;
  error: string | null;
}

/** PaddleOCR 引擎下载进度 */
export interface PaddleDownload {
  stage: 'downloading' | 'extracting' | null;
  progress: number | null;
  error: string | null;
}

export interface Permissions {
  /** 屏幕录制：没有就截不到别的程序的窗口 */
  screenCapture: boolean | null;
  /** 辅助功能：模拟粘贴 / 复制、全局拦截按键 */
  accessibility: boolean | null;
  /** 完全磁盘访问：读「信息」里的短信（短信验证码） */
  fullDiskAccess: boolean | null;
}

export interface AppInfo {
  version: string;
  dataDir: string;
  saveDir: string;
  ocr: EngineStatus;
  dataBytes: number;
  /** 默认的数据位置（和 dataDir 不一样 = 用户改过） */
  defaultDataDir: string;
  /** 上次启动搬数据位置失败的原因 */
  relocateError: string | null;
}

// ───────────────────────── 截图 ─────────────────────────

export type CaptureIntent = 'normal' | 'ocr' | 'longshot' | 'translate';
export type FinishAction = 'copy' | 'save' | 'pin' | 'ocr' | 'translate' | 'longshot' | 'ai' | 'gif' | 'video' | 'record';

export interface SessionInfo {
  sessionId: number;
  intent: CaptureIntent;
  monitor: MonitorInfo;
  imageUrlId: string;
  windows: WindowInfo[];
  cursor: [number, number] | null;
  hasFocus: boolean;
  /** 录制中开的截图（录 DATO 自己的操作）：工具条上不放录制、长截图 */
  recording: boolean;
  settings: CaptureSettings;
}

/** GIF 录制开始 / 结束（rect 是本屏局部物理坐标） */
export interface GifStateEvent {
  active: boolean;
  monitorId: number;
  rect: PhysicalRect;
  /** 录完回到录制准备（active = false 时）：录制框留在 rect */
  prep: boolean;
}

export interface GifProgress {
  elapsedMs: number;
  maxMs: number;
  frames: number;
}

export interface LongshotStateEvent {
  active: boolean;
  monitorId: number;
  rect: PhysicalRect;
}

export type LongshotStatus = 'first' | 'added' | 'revisited' | 'bottom' | 'failed' | 'toolong' | 'undone';

export interface LongshotProgress {
  frames: number;
  width: number;
  height: number;
  status: LongshotStatus;
  failures: number;
  previewVersion: number;
  seam: number | null;
  /** 最近一次拼在最前面（往上滚） */
  up: boolean;
  /** 固定头部、尾部在预览图里的高度（预览像素） */
  header: number;
  footer: number;
}

/** 逐帧报的视口伸出量（预览像素），基于 previewVersion 那版预览图 */
export interface LongshotLive {
  previewVersion: number;
  liveVersion: number;
  up: number;
  down: number;
}

/** 识别出来的一个二维码 / 条码，位置按物理像素 */
export interface ScannedCode {
  kind: string;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 贴图里识别出来的一段文字，外接框按图片物理像素 */
export interface PinText {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PinInfo {
  imageId: string;
  width: number;
  height: number;
  scale: number;
  margin: number;
  fromCapture?: boolean;
}

export interface EditorDoc {
  id: string;
  imageId: string;
  width: number;
  height: number;
  screenshotId: number | null;
}

export type EditorAction = 'copy' | 'save' | 'pin' | 'ocr' | 'translate' | 'ai';

// ───────────────────────── 剪贴板 ─────────────────────────

export type ClipType = 'text' | 'link' | 'color' | 'image' | 'files' | 'otp';

export interface ClipItem {
  id: number;
  type: ClipType;
  preview: string | null;
  hasHtml: boolean;
  filePath: string | null;
  thumbPath: string | null;
  files: string[];
  charCount: number | null;
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
  sourceApp: string | null;
  sourceIcon: string | null;
  truncated: boolean;
  /** 从别的设备同步来的 */
  remote: boolean;
  pinned: boolean;
  favorite: boolean;
  note: string | null;
  groupId: number | null;
  createdAt: number;
  lastUsedAt: number;
  /** 验证码（type = otp）所在的短信原文 */
  originText: string | null;
  /** 来自哪种设备：iphone | ipad | android | mac | macbook | pc | laptop | apple（通用剪贴板） */
  deviceKind: string | null;
}

export interface ClipDetail extends ClipItem {
  contentText: string | null;
  contentHtml: string | null;
  contentRtf: string | null;
  sourceAppPath: string | null;
}

export interface ClipQuery {
  keyword?: string;
  kinds?: ClipType[];
  pinnedOnly?: boolean;
  favoriteOnly?: boolean;
  groupId?: number | null;
  /** 只要从这个应用复制来的 */
  app?: string | null;
  /** 最后使用时间在 [since, until) 里（毫秒） */
  since?: number | null;
  until?: number | null;
  cursor?: string | null;
  limit: number;
}

export interface ClipPage {
  items: ClipItem[];
  nextCursor: string | null;
}

export interface ClipStats {
  total: number;
  pinned: number;
  favorite: number;
}

/** 历史里出现过的来源应用（筛选面板"应用"一节） */
export interface ClipSourceApp {
  name: string;
  icon: string | null;
  count: number;
}

export interface ClipGroup {
  id: number;
  name: string;
  color: string | null;
  count: number;
}

// ───────────────────────── 截图库 ─────────────────────────

export interface Shot {
  id: number;
  filePath: string;
  thumbPath: string | null;
  width: number;
  height: number;
  sizeBytes: number;
  kind: 'normal' | 'longshot' | 'gif';
  sourceApp: string | null;
  ocrText: string | null;
  hasAnnotations: boolean;
  favorite: boolean;
  note: string | null;
  createdAt: number;
}

export interface ShotQuery {
  keyword?: string;
  favoriteOnly?: boolean;
  kind?: string | null;
  cursor?: string | null;
  limit: number;
}

export interface ShotPage {
  items: Shot[];
  nextCursor: string | null;
  total: number;
}

// ───────────────────────── 识字 / 翻译 ─────────────────────────

export interface OcrBlock {
  text: string;
  box: [[number, number], [number, number], [number, number], [number, number]];
  score: number;
}

export interface BoxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface OcrLine {
  text: string;
  bbox: BoxRect;
  blockIndices: number[];
}

export interface OcrParagraph {
  text: string;
  lines: OcrLine[];
  bbox: BoxRect;
  blockIndices: number[];
}

export interface OcrResult {
  blocks: OcrBlock[];
  paragraphs: OcrParagraph[];
  plainText: string;
  rawText: string;
  engine: string;
  elapsedMs: number;
}

export interface OcrJob {
  id: string;
  status: 'running' | 'done' | 'error';
  imagePath: string;
  width: number;
  height: number;
  translate: boolean;
  recordId: number | null;
  result: OcrResult | null;
  error: string | null;
  /** 识别完已经自动复制到剪贴板 */
  copied: boolean;
}

export interface OcrRecordSummary {
  id: number;
  imagePath: string | null;
  width: number | null;
  height: number | null;
  engine: string;
  preview: string;
  charCount: number;
  elapsedMs: number | null;
  createdAt: number;
}

export interface OcrPage {
  items: OcrRecordSummary[];
  total: number;
}

export interface TranslateRequest {
  text: string;
  from?: string | null;
  to?: string | null;
  provider?: string | null;
  /** 不读缓存 */
  fresh?: boolean;
}

export interface TranslateResult {
  text: string;
  from: string;
  to: string;
  provider: string;
  cached: boolean;
}

export interface TranslateProbeResult {
  provider: string;
  ok: boolean;
  latencyMs: number;
  sample: string | null;
  error: string | null;
}

// ───────────────────────── AI 对话 ─────────────────────────

export interface AiProvider {
  id: string;
  name: string;
  kind: 'openai' | 'anthropic';
  baseUrl: string;
  /** 用户从"检测模型"结果里挑出来要用的 */
  models: string[];
  enabled: boolean;
}

export interface QuickPrompt {
  id: string;
  label: string;
  /** {text} 换成上下文文字 */
  prompt: string;
}

export interface AiSettings {
  providers: AiProvider[];
  /** 服务商id/模型名 */
  defaultModel: string;
  /** 识别表格 / 公式（AI 看图）用的模型，`服务商id/模型名`；空 = 跟默认模型一样 */
  visionModel: string;
  systemPrompt: string;
  temperature: number;
  maxTokens: number;
  thinking: ThinkingLevel;
  quickPrompts: QuickPrompt[];
  panel: { fontSize: number; width: number; height: number; layout: 'bubble' | 'plain' };
}

/** 思考深度：auto = 不指定，用模型自己的默认 */
export type ThinkingLevel = 'auto' | 'low' | 'medium' | 'high' | 'max';
export const THINKING_LEVELS: ThinkingLevel[] = ['auto', 'low', 'medium', 'high', 'max'];

export type ChatImage = { kind: 'store'; id: string } | { kind: 'file'; path: string };

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  images?: ChatImage[];
}

export interface ChatRequest {
  id: string;
  model?: string | null;
  messages: ChatMessage[];
  thinking?: ThinkingLevel;
}

export type ChatEvent =
  | { type: 'start'; model: string }
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'notice'; message: string }
  | { type: 'done' }
  | { type: 'error'; message: string };

export interface AiContext {
  text?: string | null;
  images: ChatImage[];
  source: 'selection' | 'ocr' | 'capture' | 'free';
  /** 已有的对话（挪到独立窗口时带过去） */
  history?: ChatTurn[];
  seq: number;
}

/** 对话里的一条（AiChat 内部格式，跨窗口原样传递）。 */
export interface ChatTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  sent?: string;
  images?: ChatImage[];
  template?: string;
  model?: string;
  /** 模型的思考过程（服务给了才有） */
  reasoning?: string;
  /** 回答之外的一句提示 */
  notice?: string;
  error?: string;
  streaming?: boolean;
}

/** 翻译源的标识：内置的是固定的几个名字，用户自己添加的以 custom- 开头 */
export type ProviderId = string;

/** 用户自己添加的翻译。密钥不在这里（加密存在后端） */
export interface CustomTranslator {
  id: string;
  name: string;
  /** ai = OpenAI 兼容的模型接口 | deeplx = DeepLX 这类自建接口 | http = 自己描述的任意 HTTP 接口 */
  kind: 'ai' | 'deeplx' | 'http';
  url: string;
  model: string;
  prompt: string;
  headers: string;
  body: string;
  path: string;
}

/** 翻译源要用户填的一项（密钥、应用 ID、区域……） */
export interface ProviderField {
  key: string;
  label: string;
  secret: boolean;
  required: boolean;
  hint: string;
  set: boolean;
  /** 密钥类的是打码后的样子，其余的是原样 */
  value: string | null;
}

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  free: boolean;
  /** 用户自己添加的；kind 是它的类型 */
  custom: boolean;
  kind: CustomTranslator['kind'] | null;
  /** 自填源要把必填的几项填了才算可用 */
  configured: boolean;
  enabled: boolean;
  /** 要用户填的几项和现在填没填 */
  fields: ProviderField[];
}

export interface ToastPayload {
  kind: 'success' | 'error' | 'info';
  message: string;
}

export interface ClipChanged {
  id: number;
  isNew: boolean;
}

/** 截图原位翻译的结果（坐标是本屏局部物理像素） */
export interface RegionTranslation {
  /** bold：原文是粗体（标题、表头），译文也用粗体 */
  blocks: { x: number; y: number; width: number; height: number; lineHeight: number; source: string; text: string; bold: boolean; fontSize: number }[];
  provider: string;
  from: string;
  to: string;
}

/** MCP 服务的状态（设置 → AI 工具） */
export interface McpStatus {
  running: boolean;
  url: string;
  token: string;
  error: string | null;
  /** 命令行桥接要用的程序路径 */
  command: string;
}

/** 剪贴板智能推荐的结果 */
export interface SmartSuggestion {
  /** 推荐的条目，最可能的在前；可能是空的 */
  items: ClipItem[];
  /** 模型给的一句理由（本机打分没有） */
  reason: string | null;
  /** 是 AI 模型挑的（false = 本机按词打分） */
  byAi: boolean;
  /** 看的是哪个应用 */
  app: string | null;
}

/** 邮箱验证码连哪个邮箱 */
export interface MailCodeSettings {
  enabled: boolean;
  /** qq | 163 | gmail | icloud | proton | custom */
  provider: string;
  address: string;
  /** 服务器地址，只有 custom 用 */
  host: string;
  /** 端口，custom 和 proton 用；0 = 默认 */
  port: number;
  /** tls | starttls，只有 custom 用 */
  security: string;
}

/** 邮箱验证码的连接状态 */
export type MailCodesStatus = (
  | { state: 'off' | 'incomplete' | 'offline' | 'connecting' | 'connected' }
  | { state: 'error'; message: string }
) & {
  /** 存没存密码（密码本身读不回来） */
  hasPassword: boolean;
};

/** 划词按钮的自定义玻璃：都是 0 ~ 100，默认值就是"液态玻璃"的样子 */
/** "小圆点"样式：颜色 #RRGGBB（空 = 强调色），白边开关 */
export interface PlainDot {
  color: string;
  border: boolean;
  /** 点的直径：8 / 10 / 12 / 14 */
  size: number;
}

/** 纯色划词圆点的配色：颜色 #RRGGBB，空 = 跟着深浅色主题 */
export interface SolidDot {
  background: string;
  icon: string;
  border: string;
  /** 边框粗细（0 ~ 4） */
  borderWidth: number;
  /** 阴影浓淡（0 ~ 100） */
  shadow: number;
}

export interface GlassTuning {
  dispersion: number;
  blur: number;
  refraction: number;
  magnify: number;
  veil: number;
  tint: number;
  highlight: number;
}

/** 截图界面里原位显示的表格的一格（坐标是选区图的像素） */
export interface LaidCell {
  row: number;
  col: number;
  rowSpan: number;
  colSpan: number;
  header: boolean;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** 字所在的范围 [x, y, 宽, 高]；空格子没有 */
  textBox: [number, number, number, number] | null;
  /** textBox 是按字的墨迹量的（不是的话是识字框，比字大一圈） */
  byInk?: boolean;
  /** 笔画宽 ÷ 字号：粗体的按它选半粗还是全粗 */
  stroke?: number | null;
  /** 换过字的格子（AI 重新认过）：原图里那段字（墨迹框量的是它） */
  inkText?: string;
  /** 斜体 */
  italic?: boolean;
  /** 等宽字体（代码、终端里的表） */
  mono?: boolean;
  lines: number;
  /** 字号（像素）：按墨迹高换算 */
  fontPx: number;
  /** 墨迹中心比行框中心低多少（字号的倍数） */
  centerShift: number;
  color: string;
  background: string;
  bold: boolean;
  align: 'left' | 'center' | 'right';
}

/** 一块在选区图里的范围（物理像素） */
export interface RegionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 原位识别出来的一张表。格子的坐标都是这张表所在那块（`rect`）里的物理像素 */
export interface CaptureTable {
  table: { width: number; height: number; rows: number; cols: number; cells: LaidCell[] };
  /** 字抹掉的底图（图片仓库里的编号，用 shotUrl 取，和 `rect` 一样大）；自己画的表没有底图 */
  background: string;
  /** 这张表在选区图里的范围 */
  rect: RegionRect;
  /** 自己画的表（AI 认出的行列和原位的格子对不上时）：铺在哪、线用什么颜色 */
  plain?: { x: number; y: number; width: number; height: number; line: string };
}

/** 选区里认出来的几张表（几张表、表和公式在一起时分开认），加上选区原图（摆在旁边对照） */
export interface CaptureTables {
  tables: CaptureTable[];
  source: string;
}

/** 选区里像公式的几块（表格不算）：范围、底色、字色，加上选区原图 */
export interface FormulaRegions {
  regions: { rect: RegionRect; background: string; color: string }[];
  source: string;
}

/** 选区的底色、字色和原图（原位显示公式用） */
export interface RegionStyle {
  background: string;
  color: string;
  source: string;
}

/** 录制视频（MP4）和 GIF 的设置；GIF 的帧率、录不录鼠标在 capture 里 */
export interface RecordSettings {
  resolution: 'original' | '1080p' | '720p';
  /** 视频画质 10–100，决定码率 */
  quality: number;
  codec: 'h264' | 'hevc';
  /** 系统声音、麦克风各存一条音轨 */
  separateAudioTracks: boolean;
  gifResolution: 'original' | '1080p' | '720p' | '480p';
  gifLoop: boolean;
  fps: 15 | 24 | 30 | 60;
  systemAudio: boolean;
  microphone: boolean;
  camera: boolean;
  cameraPosition: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
  cameraSize: 'small' | 'medium' | 'large';
  maxSeconds: number;
  editBeforeSave: boolean;
  /** 录成什么（录制栏最左边选） */
  format: RecordFormat;
  /** 鼠标轨迹 / 点击涟漪的颜色 #rrggbb；空 = 不画 */
  trailColor: string;
  clickColor: string;
  mouseHighlight: boolean;
  mouseButtons: boolean;
  mouseScroll: boolean;
  /** 录制时把按下的键显示在画面角落 */
  keystrokes: boolean;
  /** 动图底下画进度条 / 播放时间 */
  progress: 'off' | 'bar' | 'time';
  /** 点开始后倒数几秒 */
  countdown: number;
  /** 摄像头画面左上角在选区里的位置（占选区宽高的比例）；null = 左下角 */
  cameraAt: [number, number] | null;
  cameraShape: 'circle' | 'square' | 'rounded';
  /** 摄像头画面大小（逻辑像素） */
  cameraPx: number;
  effects: RecordEffects;
  autoHideToolbar: boolean;
  notifyDone: boolean;
}

export type RecordFormat = 'mp4' | 'gif' | 'apng';

/** 录制效果的细节（录制栏「效果设置」） */
export interface RecordEffects {
  trailMs: number;
  keyboardPx: number;
  keyboardBg: string;
  keyboardFg: string;
  highlightRadius: number;
  highlightColor: string;
  progressColor: string;
}

export type MediaKind = 'microphone' | 'camera';
export type MediaAccess = 'granted' | 'denied' | 'notDetermined' | 'unsupported';

/** 录完待剪辑的一段（GIF 或视频） */
export interface RecordEditInfo {
  id: number;
  format: 'gif' | 'mp4';
  durationMs: number;
  width: number;
  height: number;
  /** 临时文件路径（视频用 asset 协议播放） */
  path: string;
  thumbs: { ms: number; url: string }[];
}

/** 自己画的右键菜单的一项（见 popmenu.rs）：图标是 lucide 图标的名字 */
export type PopItem =
  | { kind: 'item'; id: string; label: string; icon?: string; shortcut?: string; checked?: boolean; disabled?: boolean; danger?: boolean; submenu?: PopItem[] }
  | { kind: 'separator' }
  /** 一排小按钮（旋转、翻转这种一组小操作）：有 `text` 的显示文字（比如 50%），否则显示图标；`on` 是当前选中的那个 */
  | { kind: 'row'; label: string; items: { id: string; icon?: string; label: string; text?: string; on?: boolean }[] };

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
