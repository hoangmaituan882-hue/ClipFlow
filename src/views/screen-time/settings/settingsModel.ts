// 屏幕时间独立设置窗口纯视图模型：
// - 录制与画质日耗估算（按真实截屏间隔、去重保留率、格式/目标大小换算）
// - 环形配额仪表归一化与风险色阶判定
// - 设置目录路由归一化与侧栏全文即时检索

export type SettingsSectionId = 'recording' | 'focus' | 'privacy' | 'ai' | 'telemetry' | 'shortcuts';

export type DedupeSensitivity = 'off' | 'loose' | 'balanced' | 'strict';
export type CaptureImageFormat = 'webp' | 'jpeg' | 'png';

export const CAPTURE_INTERVAL_STEPS = [1, 2, 3, 5, 10, 15, 30, 60, 120, 300] as const;

export function normalizeSettingsSection(raw: string | null | undefined): SettingsSectionId {
  const key = (raw ?? '').trim().toLowerCase();
  switch (key) {
    case 'focus':
    case 'island':
      return 'focus';
    case 'privacy':
    case 'security':
      return 'privacy';
    case 'ai':
    case 'ai-settings':
    case 'ocr':
    case 'models':
      return 'ai';
    case 'telemetry':
    case 'pulse':
    case 'system':
      return 'telemetry';
    case 'shortcuts':
    case 'hotkeys':
      return 'shortcuts';
    default:
      return 'recording';
  }
}

export interface CaptureFootprintEstimate {
  rawFramesPerHour: number;
  keptFramesPerHour: number;
  keptFramesPer8h: number;
  estFrameKb: number;
  rawMbPer8h: number;
  netMbPer8h: number;
  savedMbPer8h: number;
  savedPct: number;
  keptPct: number;
  tier: 'light' | 'balanced' | 'heavy';
}

const DEDUPE_KEEP_RATIO: Record<DedupeSensitivity, number> = {
  off: 1.0,
  loose: 0.72,
  balanced: 0.45,
  strict: 0.24,
};

const FORMAT_AVG_KB: Record<CaptureImageFormat, number> = {
  webp: 165,
  jpeg: 115,
  png: 380,
};

export function estimateCaptureFootprint(opts: {
  intervalSecs: number;
  dedupe: DedupeSensitivity;
  imageFormat: CaptureImageFormat;
  targetSizeEnabled: boolean;
  targetKb: number;
}): CaptureFootprintEstimate {
  const safeInterval = Math.max(1, Math.min(3600, opts.intervalSecs || 5));
  const keepRatio = DEDUPE_KEEP_RATIO[opts.dedupe] ?? 0.45;
  const estFrameKb = opts.targetSizeEnabled
    ? Math.max(60, Math.min(1024, opts.targetKb > 0 ? opts.targetKb : 240))
    : FORMAT_AVG_KB[opts.imageFormat] ?? 165;

  const rawFramesPerHour = Math.round(3600 / safeInterval);
  const keptFramesPerHour = Math.max(1, Math.round(rawFramesPerHour * keepRatio));
  const keptFramesPer8h = keptFramesPerHour * 8;
  const rawMbPer8h = (rawFramesPerHour * 8 * estFrameKb) / 1024;
  const netMbPer8h = (keptFramesPer8h * estFrameKb) / 1024;
  const savedMbPer8h = Math.max(0, rawMbPer8h - netMbPer8h);
  const savedPct = rawMbPer8h > 0 ? Math.round((savedMbPer8h / rawMbPer8h) * 100) : 0;
  const keptPct = Math.max(0, Math.min(100, 100 - savedPct));
  const tier: CaptureFootprintEstimate['tier'] =
    netMbPer8h <= 260 ? 'light' : netMbPer8h <= 900 ? 'balanced' : 'heavy';

  return {
    rawFramesPerHour,
    keptFramesPerHour,
    keptFramesPer8h,
    estFrameKb,
    rawMbPer8h,
    netMbPer8h,
    savedMbPer8h,
    savedPct,
    keptPct,
    tier,
  };
}

export function formatEstMb(mb: number): string {
  if (!Number.isFinite(mb) || mb <= 0) return '0 MB';
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  if (mb >= 100) return `${Math.round(mb)} MB`;
  return `${mb.toFixed(1)} MB`;
}

export function formatIntervalLabel(secs: number, isZh: boolean): string {
  if (secs < 60) return isZh ? `${secs} 秒` : `${secs}s`;
  const mins = Math.round(secs / 60);
  return isZh ? `${mins} 分钟` : `${mins}m`;
}

export type MeterTone = 'accent' | 'warn' | 'danger';

export function computeRingMeter(used: number, total: number): {
  pct: number;
  tone: MeterTone;
} {
  if (total <= 0) {
    return { pct: 0, tone: 'accent' };
  }
  const pct = Math.max(0, Math.min(100, Math.round((used / total) * 100)));
  const tone: MeterTone = pct >= 85 ? 'danger' : pct >= 65 ? 'warn' : 'accent';
  return { pct, tone };
}

export interface SettingsSearchEntry {
  id: string;
  section: SettingsSectionId;
  titleZh: string;
  titleEn: string;
  descZh: string;
  descEn: string;
  keywords: string;
}

export const SETTINGS_SEARCH_ENTRIES: SettingsSearchEntry[] = [
  {
    id: 'capture-status',
    section: 'recording',
    titleZh: '录制状态与后台常驻',
    titleEn: 'Capture Status & Background',
    descZh: '开始/停止自动截图、开机自启、关闭窗口继续后台运行',
    descEn: 'Start or pause capture, login launch, keep running in tray',
    keywords: '录制 截图 引擎 托盘 自启 暂停 capture recording tray autostart background',
  },
  {
    id: 'capture-interval',
    section: 'recording',
    titleZh: '截屏间隔与离开判定',
    titleEn: 'Capture Interval & Idle Away',
    descZh: '1 秒至 5 分钟采样间隔，无操作自动标记离开',
    descEn: '1s–5m frame interval and idle away threshold',
    keywords: '间隔 频率 离开 空闲 1秒 5秒 interval idle away',
  },
  {
    id: 'dedupe',
    section: 'recording',
    titleZh: '画面去重灵敏度',
    titleEn: 'Frame Deduplication',
    descZh: '关闭、宽松、均衡、严格四档去重策略',
    descEn: 'Skip unchanged frames across off/loose/balanced/strict',
    keywords: '去重 静止 帧差 dhash dedupe sensitivity',
  },
  {
    id: 'image-format',
    section: 'recording',
    titleZh: '图片格式与目标大小',
    titleEn: 'Image Format & Target Size',
    descZh: 'WebP 无损、JPEG、PNG 与每帧体积上限',
    descEn: 'WebP lossless, JPEG, PNG and per-frame KB limit',
    keywords: 'webp jpeg png 压缩 画质 体积 磁盘 format quality size kb',
  },
  {
    id: 'focus-goal',
    section: 'focus',
    titleZh: '每日专注目标',
    titleEn: 'Daily Focus Goal',
    descZh: '设置 2–8 小时每日专注时长目标',
    descEn: 'Daily focus duration target (2–8 hours)',
    keywords: '专注 目标 时长 三环 focus goal hours',
  },
  {
    id: 'island-sync',
    section: 'focus',
    titleZh: '灵动岛联动与分心提醒',
    titleEn: 'Dynamic Island & Drift Nudge',
    descZh: '同步展示专注进度与持续分心等待提醒时长',
    descEn: 'Show live focus status and gentle drift nudges on the Island',
    keywords: '灵动岛 分心 提醒 纠偏 dynamic island drift nudge',
  },
  {
    id: 'privacy-blur',
    section: 'privacy',
    titleZh: '防窥模糊',
    titleEn: 'Privacy Blur',
    descZh: '实时模糊窗口标题与截图缩略图',
    descEn: 'Blur window titles and screenshot thumbnails',
    keywords: '防窥 模糊 隐私 遮挡 blur privacy',
  },
  {
    id: 'privacy-redaction',
    section: 'privacy',
    titleZh: '跳过无痕窗与敏感信息涂黑',
    titleEn: 'Private Windows & Auto-Redaction',
    descZh: '跳过无痕与密码管理器，落盘前本地遮挡密钥与卡号',
    descEn: 'Skip private windows and mask passwords, API keys, and cards locally',
    keywords: '无痕 密码 敏感 涂黑 密钥 银行卡 redact incognito secret',
  },
  {
    id: 'keep-starred',
    section: 'privacy',
    titleZh: '始终保留收藏截图',
    titleEn: 'Always Keep Favorites',
    descZh: '收藏帧豁免历史压缩与过期自动清理',
    descEn: 'Exempt starred screenshots from compression and expiry',
    keywords: '收藏 星标 保留 清理 starred favorites keep',
  },
  {
    id: 'ai-health',
    section: 'ai',
    titleZh: 'AI 可用性检测与云端配额',
    titleEn: 'AI Health Check & Cloud Quota',
    descZh: '端到端实测对话、动态看图、OCR 通道与今日配额仪表',
    descEn: 'Live chat, vision, OCR availability probes and quota gauges',
    keywords: 'ai 可用性 检测 探针 配额 限流 熔断 health probe quota',
  },
  {
    id: 'ocr-engine',
    section: 'ai',
    titleZh: '屏幕文字识别（OCR）与降级链',
    titleEn: 'Screen OCR Engine & Fallback Chain',
    descZh: '硅基流动共享密钥、自定义视觉模型、后台限速补全与本地降级',
    descEn: 'SiliconFlow shared key, custom VLM, slow cloud queue and local fallback',
    keywords: 'ocr 文字 识别 硅基流动 siliconflow deepseek paddle rapid 降级 可信度 密钥',
  },
  {
    id: 'ai-providers',
    section: 'ai',
    titleZh: '动态归纳与模型服务商',
    titleEn: 'Moments AI & Model Providers',
    descZh: '配置对话模型、动态看图模型、自动归纳频率与 API 服务商',
    descEn: 'Configure chat/vision models, auto-summarization schedule and providers',
    keywords: '动态 归纳 模型 服务商 ollama openai deepseek anthropic provider moments',
  },
  {
    id: 'telemetry-tracks',
    section: 'telemetry',
    titleZh: '系统多轨记录项目',
    titleEn: 'System Telemetry Tracks',
    descZh: 'CPU、GPU 显存、网络磁盘、音频电平、正在播放与电池供电',
    descEn: 'CPU, GPU, network, disk, audio levels, media and battery tracks',
    keywords: '多轨 系统 cpu gpu 内存 显存 网络 磁盘 音频 麦克风 媒体 电池 pulse telemetry',
  },
  {
    id: 'shortcuts-list',
    section: 'shortcuts',
    titleZh: '屏幕时间快捷键一览',
    titleEn: 'Screen Time Shortcuts',
    descZh: '搜索屏幕记忆、切换视图、日期步进与防窥模糊键位',
    descEn: 'Recall search, view switching, date stepping and privacy blur keys',
    keywords: '快捷键 热键 键盘 ctrl alt shift shortcut hotkey key',
  },
];

export function searchSettingsEntries(query: string, isZh: boolean): SettingsSearchEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  return SETTINGS_SEARCH_ENTRIES.filter((entry) => {
    const haystack = [
      entry.titleZh,
      entry.titleEn,
      entry.descZh,
      entry.descEn,
      entry.keywords,
      isZh ? entry.titleZh : entry.titleEn,
    ]
      .join(' ')
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
