// 与 Rust 侧序列化结构一一对应（serde rename_all = camelCase）。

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

export type IslandCollapsedMode = 'classic' | 'ticker';

export type IslandTickerSlotId =
  | 'timers'
  | 'clock'
  | 'weather'
  | 'screentime'
  | 'media'
  | 'calendar'
  | 'system'
  | 'year'
  | 'input';

export type IslandTickerTimersPriority = 'timers_only' | 'mix';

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
  /** 收起态显示模式：ticker（缺口循环条，默认，彻底取消左右小球）| classic（经典单槽，仅保留非计时器伴随圆泡） */
  collapsedMode?: IslandCollapsedMode;
  /** 循环缺口条启用的槽位及顺序 */
  tickerItems?: string[];
  /** 循环缺口条自动切换间隔（秒，0 表示仅手动滚轮切换） */
  tickerIntervalSec?: number;
  /** 有计时器运行时的循环策略：timers_only（专注优先，默认）| mix（与常态槽混排轮播） */
  tickerTimersPriority?: IslandTickerTimersPriority;
  /** 循环缺口条多槽位时显示右上角数量角标（历史兼容保留） */
  tickerShowCountBadge?: boolean;
  /** 开启灵动岛开发者实验室（在主窗口灵动岛页显示「开发者」调试页） */
  developerMode?: boolean;
  /** 实验特性：微动活图标（天气/咖啡/系统/专注等图标的柔和无感微律动） */
  livingIcons?: boolean;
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
