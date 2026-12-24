// 「屏幕时间 · 存储」主页面（视觉架构与核心体验适配自 ScreenMemoDesktop，AGPL-3.0）：
// 1. 头条（Hero）：N 天的屏幕记忆，共占 X.XX GB + 14 天估算进度 pips / 续航预测 + 依据 + 整盘分段条
// 2. 存储刻度卡（RulerCard）：每日柱状刻度（支持 30 天 / 90 天 / 全部、占用 / 帧数切换、压缩与过期标线、悬停当日应用占用浮卡、同卡底栏维护控件与即时预览）
// 3. 双栏区：左「每一个字节」（线性占比条 + 最大余数法 100.0% + 缓存就地清空）× 右「设备与位置（支持自定义图片保存位置与迁移）」+「一周里的记录时段（7×24 打卡矩阵）」
// 4. 整宽底栏：「按应用」占用账本（图标 + 占比条 + 帧数 + 30 日微柱 + 点击推入应用详情）

import '../styles/storage-base.css';
import '../styles/storage-extra.css';

import * as RadixDialog from '@radix-ui/react-dialog';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  ChevronDown,
  FolderCog,
  FolderOpen,
  HardDrive,
  Layers,
  Minimize2,
  Monitor,
  RefreshCw,
  RotateCcw,
  ScanText,
  Sparkles,
  TriangleAlert,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { screenRecord, system } from '@/lib/ipc';
import { assetUrl } from '@/lib/platform';
import type {
  LegacyRecompressPreview,
  LegacyRecompressStatus,
  LocalOcrBackfillStatus,
  MaintenancePolicyInput,
  ScreenRecordMaintenanceRun,
  StorageAppDayStat,
} from '@/lib/types';
import { AnimatedValue, Button, Collapsible, Select, Switch } from '@/ui/controls';
import { notify } from '@/ui/overlays';

import { fallbackColorForName, stageColorVar, todayDayKey } from '../format';
import { ScreenTimeSegmented } from '../ScreenTimeSegmented';
import { useScreenTime } from '../useScreenTimeState';
import {
  buildPunchcard,
  buildRulerColumns,
  countRecordedDays,
  fmtCount,
  fmtSize,
  fmtSizeParts,
  largestRemainderTenths,
  MIN_HISTORY_DAYS,
  projectRunway,
  recentDailyRate,
  splitDisplayPath,
  type RulerCol,
  type RulerRange,
} from './storageModel';

type AxisMode = 'bytes' | 'frames';
type CacheKind = 'temp' | 'exports' | 'icons' | 'thumbs';

const COMPRESS_OPTIONS = [
  { value: 0, zh: '不压缩', en: 'No compression' },
  { value: 3, zh: '3 天后', en: 'After 3d' },
  { value: 7, zh: '7 天后', en: 'After 7d' },
  { value: 30, zh: '30 天后', en: 'After 30d' },
  { value: 90, zh: '90 天后', en: 'After 90d' },
  { value: 180, zh: '180 天后', en: 'After 180d' },
  { value: 365, zh: '1 年后', en: 'After 1y' },
];

const EXPIRE_OPTIONS = [
  { value: 0, zh: '永不过期', en: 'Never expire' },
  { value: 30, zh: '保留 30 天', en: 'Keep 30d' },
  { value: 90, zh: '保留 90 天', en: 'Keep 90d' },
  { value: 180, zh: '保留 180 天', en: 'Keep 180d' },
  { value: 365, zh: '保留 1 年', en: 'Keep 1y' },
  { value: 730, zh: '保留 2 年', en: 'Keep 2y' },
];

const WEEKDAYS_ZH = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const WEEKDAYS_EN = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function fmtMd(day: string): string {
  const [, m, d] = day.split('-').map(Number);
  return `${m}/${d}`;
}

function fmtYmdSlash(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return `${y}/${m}/${d}`;
}

function fmtWeekday(day: string, isZh: boolean): string {
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
  return dt.toLocaleDateString(isZh ? 'zh-CN' : 'en-US', { weekday: 'short' });
}

function fmtLastRun(run: ScreenRecordMaintenanceRun | null, isZh: boolean): string {
  if (!run || !run.finishedAtMs) return isZh ? '还没维护过' : 'Never maintained';
  const dt = new Date(run.finishedAtMs);
  const time = `${String(dt.getMonth() + 1)}/${dt.getDate()} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
  const bits: string[] = [];
  if (run.compressedCount > 0) bits.push(isZh ? `压缩 ${fmtCount(run.compressedCount)} 帧` : `compressed ${run.compressedCount}`);
  if (run.deletedCount > 0) bits.push(isZh ? `删除 ${fmtCount(run.deletedCount)} 帧` : `deleted ${run.deletedCount}`);
  const detail = bits.length
    ? `${bits.join(isZh ? '、' : ', ')}${run.bytesFreed > 0 ? (isZh ? `，腾出 ${fmtSize(run.bytesFreed)}` : `, freed ${fmtSize(run.bytesFreed)}`) : ''}`
    : isZh
      ? '没有需要处理的记录'
      : 'Nothing to process';
  return isZh ? `上次维护 ${time} · ${detail}` : `Last run ${time} · ${detail}`;
}

export function StorageWorkspace({
  onSelectApp,
}: {
  onSelectApp?: (appId: number) => void;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();
  const today = todayDayKey();

  const [range, setRange] = useState<RulerRange>('all');
  const [axisMode, setAxisMode] = useState<AxisMode>('bytes');
  const [hoverColIdx, setHoverColIdx] = useState<number | null>(null);
  const [hoverPunch, setHoverPunch] = useState<{ w: number; h: number } | null>(null);
  const [appsExpanded, setAppsExpanded] = useState(false);

  // 维护策略草稿（实时同步后端预览）
  const [policy, setPolicy] = useState<MaintenancePolicyInput | null>(null);
  const [initialPolicy, setInitialPolicy] = useState<MaintenancePolicyInput | null>(null);
  const [confirmExpire, setConfirmExpire] = useState(false);
  const [runningMaint, setRunningMaint] = useState(false);

  // 自定义图片位置与缓存清理状态
  const [movingDir, setMovingDir] = useState(false);
  const [dirMovePrompt, setDirMovePrompt] = useState<{
    mode: 'set' | 'reset';
    pickedDir: string | null;
  } | null>(null);
  const [clearedMap, setClearedMap] = useState<Partial<Record<CacheKind, number>>>({});
  const [clearingKind, setClearingKind] = useState<CacheKind | null>(null);

  const { data: overview, isLoading } = useQuery({
    queryKey: ['sr-storage-overview'],
    queryFn: () => screenRecord.storageOverview(),
    refetchInterval: 30_000,
  });

  useEffect(() => {
    if (!overview) return;
    const m = overview.maintenance;
    const next: MaintenancePolicyInput = {
      compressAfterDays: m.compressAfterDays,
      compressTargetKb: m.compressTargetKb,
      expireAfterDays: m.expireAfterDays,
      keepStarred: m.keepStarred,
      autoMaintenance: m.autoMaintenance,
    };
    setPolicy((prev) => prev ?? next);
    setInitialPolicy((prev) => prev ?? next);
  }, [overview]);

  const effectivePolicy = useMemo<MaintenancePolicyInput>(
    () =>
      policy ?? {
        compressAfterDays: 30,
        compressTargetKb: 240,
        expireAfterDays: 0,
        keepStarred: true,
        autoMaintenance: false,
      },
    [policy],
  );

  const { data: preview } = useQuery({
    queryKey: ['sr-maint-preview', effectivePolicy],
    queryFn: () => screenRecord.previewMaintenance(effectivePolicy),
    enabled: Boolean(overview),
  });

  // 全量本地 OCR 与敏感脱敏队列（从画面时间轴横幅统一迁入存储页）
  const localOcrQuery = useQuery<LocalOcrBackfillStatus>({
    queryKey: ['sr-local-ocr-status', 'all'],
    queryFn: () => screenRecord.localOcrStatus(null),
    staleTime: 5_000,
  });
  const [liveLocalOcr, setLiveLocalOcr] = useState<LocalOcrBackfillStatus | null>(null);
  useEvent('screen-record-local-ocr-progress', (payload) => {
    setLiveLocalOcr(payload);
    if (!payload.running) {
      void qc.invalidateQueries({ queryKey: ['sr-local-ocr-status'] });
      void qc.invalidateQueries({ queryKey: ['sr-recompress-preview'] });
      void qc.invalidateQueries({ queryKey: ['sr-day-frames'] });
    }
  });
  const localOcr = liveLocalOcr ?? localOcrQuery.data ?? null;
  const ocrPending = localOcr?.pendingCount ?? 0;
  const ocrFailed = localOcr?.failedCount ?? 0;
  const ocrRunning = Boolean(localOcr?.running);

  // 历史原图一键转省空间（有损 WebP + 同步刷新 420px 缩略图）
  const recompressPreviewQuery = useQuery<LegacyRecompressPreview>({
    queryKey: ['sr-recompress-preview', effectivePolicy.keepStarred],
    queryFn: () => screenRecord.recompressLegacyPreview(effectivePolicy.keepStarred),
    enabled: Boolean(overview),
  });
  const recompressStatusQuery = useQuery<LegacyRecompressStatus>({
    queryKey: ['sr-recompress-status'],
    queryFn: () => screenRecord.recompressLegacyStatus(),
    staleTime: 5_000,
  });
  const [liveRecompress, setLiveRecompress] = useState<LegacyRecompressStatus | null>(null);
  useEvent('screen-record-recompress-progress', (payload) => {
    setLiveRecompress(payload);
    if (!payload.running && payload.finished) {
      void qc.invalidateQueries({ queryKey: ['sr-recompress-preview'] });
      void qc.invalidateQueries({ queryKey: ['sr-recompress-status'] });
      void qc.invalidateQueries({ queryKey: ['sr-storage-overview'] });
      void qc.invalidateQueries({ queryKey: ['sr-sidebar'] });
      void qc.invalidateQueries({ queryKey: ['sr-day-frames'] });
      if (payload.converted > 0) {
        notify.success(
          isZh
            ? `已将 ${fmtCount(payload.converted)} 张历史原图转为省空间格式，腾出 ${fmtSize(payload.bytesFreed)}`
            : `Converted ${payload.converted} frames, freed ${fmtSize(payload.bytesFreed)}`,
        );
      }
    }
  });
  const recompressStatus = liveRecompress ?? recompressStatusQuery.data ?? null;
  const recompressRunning = Boolean(recompressStatus?.running);
  const recompressPreview = recompressPreviewQuery.data ?? null;

  const refreshAll = () => {
    void qc.invalidateQueries({ queryKey: ['sr-storage-overview'] });
    void qc.invalidateQueries({ queryKey: ['sr-maint-preview'] });
    void qc.invalidateQueries({ queryKey: ['sr-recompress-preview'] });
    void qc.invalidateQueries({ queryKey: ['sr-local-ocr-status'] });
    void qc.invalidateQueries({ queryKey: ['sr-sidebar'] });
    void qc.invalidateQueries({ queryKey: ['sr-apps'] });
  };

  const updatePolicy = async (patch: Partial<MaintenancePolicyInput>) => {
    const next = { ...effectivePolicy, ...patch };
    setPolicy(next);
    setConfirmExpire(false);
    try {
      await screenRecord.updateMaintenance(next);
      refreshAll();
    } catch (err) {
      notify.error(err);
    }
  };

  const policyDirty =
    initialPolicy !== null &&
    (initialPolicy.compressAfterDays !== effectivePolicy.compressAfterDays ||
      initialPolicy.compressTargetKb !== effectivePolicy.compressTargetKb ||
      initialPolicy.expireAfterDays !== effectivePolicy.expireAfterDays ||
      initialPolicy.keepStarred !== effectivePolicy.keepStarred ||
      initialPolicy.autoMaintenance !== effectivePolicy.autoMaintenance);

  const handleRunMaintenance = async () => {
    if (preview && preview.expireCount > 0 && !confirmExpire) {
      setConfirmExpire(true);
      return;
    }
    setRunningMaint(true);
    setConfirmExpire(false);
    try {
      const res = await screenRecord.runMaintenance(effectivePolicy);
      setInitialPolicy(effectivePolicy);
      refreshAll();
      notify.success(
        isZh
          ? `维护完成：压缩 ${res.compressedCount} 帧、删除 ${res.deletedCount} 帧${res.bytesFreed > 0 ? `，腾出 ${fmtSize(res.bytesFreed)}` : ''}`
          : `Maintenance done: ${res.compressedCount} compressed, ${res.deletedCount} deleted`,
      );
    } catch (err) {
      notify.error(err);
    } finally {
      setRunningMaint(false);
    }
  };

  const executeCaptureDirChange = async (
    mode: 'set' | 'reset',
    pickedDir: string | null,
    migrate: boolean,
  ) => {
    setMovingDir(true);
    try {
      const res = await screenRecord.setCaptureDir(mode === 'set' ? pickedDir : null, migrate);
      refreshAll();
      if (mode === 'set') {
        notify.success(
          isZh
            ? migrate
              ? `已切换图片位置并迁移 ${res.migratedCount} 帧`
              : `已设置图片保存位置：${res.framesDir}`
            : `Screenshot folder updated: ${res.framesDir}`,
        );
      } else {
        notify.success(
          isZh
            ? migrate
              ? `已恢复默认位置并迁回 ${res.migratedCount} 帧`
              : '已恢复默认图片保存位置'
            : 'Default screenshot folder restored',
        );
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setMovingDir(false);
    }
  };

  const handlePickCaptureDir = async () => {
    const picked = await system.pickDirectory();
    if (!picked) return;
    const hasFrames = (overview?.frames.count ?? 0) > 0;
    if (hasFrames) {
      // 提供三选一弹框（迁移并切换 / 仅新图切换 / 取消），确保取消零变更（P3-02）
      setDirMovePrompt({ mode: 'set', pickedDir: picked });
      return;
    }
    await executeCaptureDirChange('set', picked, false);
  };

  const handleResetCaptureDir = async () => {
    const hasFrames = (overview?.frames.count ?? 0) > 0;
    if (hasFrames) {
      setDirMovePrompt({ mode: 'reset', pickedDir: null });
      return;
    }
    await executeCaptureDirChange('reset', null, false);
  };

  const handleClearCache = async (kind: CacheKind) => {
    setClearingKind(kind);
    try {
      const res = await screenRecord.clearCache(kind);
      setClearedMap((prev) => ({ ...prev, [kind]: (prev[kind] ?? 0) + res.bytesFreed }));
      refreshAll();
      notify.success(isZh ? `已腾出 ${fmtSize(res.bytesFreed)}` : `Freed ${fmtSize(res.bytesFreed)}`);
    } catch (err) {
      notify.error(err);
    } finally {
      setClearingKind(null);
    }
  };

  // 派生统计量
  const recordedDays = useMemo(
    () => countRecordedDays(overview?.days ?? [], today),
    [overview?.days, today],
  );
  const rate = useMemo(
    () => recentDailyRate(overview?.days ?? [], today),
    [overview?.days, today],
  );
  const runway = useMemo(
    () =>
      overview
        ? projectRunway({
            recordedDays,
            freeBytes: overview.disk?.freeBytes ?? 0,
            rate,
            policy: effectivePolicy,
          })
        : null,
    [overview, recordedDays, rate, effectivePolicy],
  );

  const rulerCols = useMemo<RulerCol[]>(
    () => buildRulerColumns(overview?.days ?? [], today, range, effectivePolicy),
    [overview?.days, today, range, effectivePolicy],
  );

  const appsByDay = useMemo(() => {
    const m = new Map<string, StorageAppDayStat[]>();
    for (const r of overview?.appDays ?? []) {
      const arr = m.get(r.day) ?? [];
      arr.push(r);
      m.set(r.day, arr);
    }
    return m;
  }, [overview?.appDays]);

  const punch = useMemo(() => buildPunchcard(overview?.hours ?? []), [overview?.hours]);

  // 每一个字节（按大小排序，原图与已压缩始终相邻）
  const footprintRows = useMemo(() => {
    if (!overview) return [];
    const fp = overview.footprint;
    const base = [
      {
        key: 'raw',
        label: isZh ? '截图 · 原图' : 'Screenshots · Original',
        desc: isZh
          ? `${fmtCount(overview.frames.rawCount)} 帧，原画质`
          : `${fmtCount(overview.frames.rawCount)} original frames`,
        bytes: fp.rawBytes,
        color: 'var(--st-ink)',
        clearable: null as CacheKind | null,
      },
      ...(fp.compressedBytes > 0
        ? [
            {
              key: 'compressed',
              label: isZh ? '截图 · 已压缩' : 'Screenshots · Compressed',
              desc: isZh
                ? `${fmtCount(overview.frames.compressedCount)} 帧，文字照常可搜`
                : `${fmtCount(overview.frames.compressedCount)} compressed frames`,
              bytes: fp.compressedBytes,
              color: 'var(--st-ink-3)',
              clearable: null as CacheKind | null,
            },
          ]
        : []),
      {
        key: 'database',
        label: isZh ? '数据库' : 'Database',
        desc: isZh ? 'OCR 文字、全文索引、应用与活动片段' : 'OCR text, FTS5 index & sessions',
        bytes: fp.databaseBytes,
        color: 'var(--st-flow)',
        clearable: null as CacheKind | null,
      },
      {
        key: 'wal',
        label: isZh ? '数据库日志 (WAL)' : 'Database WAL',
        desc: isZh ? '自动合并写回主库' : 'SQLite write-ahead log',
        bytes: fp.databaseWalBytes,
        color: 'var(--st-create)',
        clearable: null as CacheKind | null,
      },
      {
        key: 'exports',
        label: isZh ? '延时回放导出' : 'Replay Exports',
        desc: isZh ? '生成的 GIF 延时文件，可安全清理' : 'Generated timelapse GIFs',
        bytes: fp.exportsBytes,
        color: 'var(--st-browse)',
        clearable: 'exports' as CacheKind | null,
      },
      {
        key: 'icons',
        label: isZh ? '应用图标缓存' : 'App Icon Cache',
        desc: isZh ? '列表小图标，清空后按需重建' : 'Cached app icons',
        bytes: fp.iconsCacheBytes,
        color: 'var(--st-good)',
        clearable: 'icons' as CacheKind | null,
      },
      ...((fp.thumbsCacheBytes ?? 0) > 0
        ? [
            {
              key: 'thumbs',
              label: isZh ? '缩略图缓存' : 'Thumbnail Cache',
              desc: isZh ? '420px 列表预览图，清空后浏览时自动重建' : '420px thumbnails, rebuilt on demand',
              bytes: fp.thumbsCacheBytes ?? 0,
              color: 'var(--cn-accent)',
              clearable: 'thumbs' as CacheKind | null,
            },
          ]
        : []),
      {
        key: 'temp',
        label: isZh ? '临时缓存' : 'Temp Cache',
        desc: isZh ? '临时转换文件，可随时清空' : 'Temporary scratch files',
        bytes: fp.tempBytes,
        color: 'var(--st-distract)',
        clearable: 'temp' as CacheKind | null,
      },
      {
        key: 'other',
        label: isZh ? '日志与配置' : 'Logs & Config',
        desc: isZh ? '运行日志、settings.json 与 Memory.md' : 'Logs, settings & Memory.md',
        bytes: fp.otherBytes,
        color: 'var(--st-away)',
        clearable: null as CacheKind | null,
      },
    ];
    const nonEmpty = base.filter((r) => r.bytes > 0 || r.key === 'raw' || r.key === 'database');
    const tenths = largestRemainderTenths(nonEmpty.map((r) => r.bytes));
    return nonEmpty.map((r, i) => ({ ...r, tenthPct: tenths[i] ?? 0 }));
  }, [overview, isZh]);

  const axisOptions = useMemo<{ value: AxisMode; label: string }[]>(
    () => [
      { value: 'bytes', label: isZh ? '占用' : 'Size' },
      { value: 'frames', label: isZh ? '帧数' : 'Frames' },
    ],
    [isZh],
  );

  // 标尺范围总量外提至单次 useMemo，避免在逐日 .filter() 回调内重复重建 buildRulerColumns（P3-02）
  const rangeTotals = useMemo<Record<RulerRange, number>>(() => {
    if (!overview) return { all: 0, '30': 0, '90': 0 };
    const cutoff30 = buildRulerColumns(overview.days, today, '30', effectivePolicy)[0]?.day;
    const cutoff90 = buildRulerColumns(overview.days, today, '90', effectivePolicy)[0]?.day;
    let sum30 = 0;
    let sum90 = 0;
    for (const d of overview.days) {
      if (cutoff30 && d.day >= cutoff30) sum30 += d.bytes;
      if (cutoff90 && d.day >= cutoff90) sum90 += d.bytes;
    }
    return {
      all: overview.frames.bytes,
      '30': sum30,
      '90': sum90,
    };
  }, [overview, today, effectivePolicy]);

  if (isLoading && !overview) {
    return (
      <div className="st-card st-empty">
        <span className="st-empty__sub">…</span>
      </div>
    );
  }

  if (!overview) return null;

  const totalParts = fmtSizeParts(overview.footprint.totalBytes);
  const disk = overview.disk;
  const appBytes = overview.footprint.totalBytes;
  const otherDiskBytes = disk ? Math.max(0, disk.totalBytes - disk.freeBytes - appBytes) : 0;
  const diskTotal = Math.max(1, disk?.totalBytes ?? appBytes);
  const lowDisk =
    Boolean(disk && disk.freeBytes / Math.max(1, disk.totalBytes) < 0.05) ||
    (runway?.kind === 'days' && runway.days < 30);

  const firstDay = overview.days[0]?.day ?? null;
  const maxColVal = Math.max(
    1,
    ...rulerCols.map((c) => (axisMode === 'bytes' ? c.bytes : c.count)),
  );
  const hoverCol = hoverColIdx !== null ? rulerCols[hoverColIdx] ?? null : null;
  const hoverApps = hoverCol ? (appsByDay.get(hoverCol.day) ?? []).slice(0, 3) : [];
  const hasFuturePads = rulerCols.some((c) => c.future);

  const framesSplit = splitDisplayPath(overview.framesDir);
  const dataSplit = splitDisplayPath(overview.dataDir);
  const nowDt = new Date();
  const nowWd = (nowDt.getDay() + 6) % 7; // 0=Mon..6=Sun
  const nowHr = nowDt.getHours();

  const totalAppLedgerBytes = Math.max(1, overview.apps.reduce((s, a) => s + a.bytes, 0));
  const headLedgerApps = overview.apps.slice(0, 12);
  const extraLedgerApps = overview.apps.slice(12);
  const hiddenAppCount = extraLedgerApps.length;

  const nothingMaintEnabled =
    effectivePolicy.compressAfterDays === 0 && effectivePolicy.expireAfterDays === 0;
  const hasMaintWork = Boolean(preview && preview.compressCount + preview.expireCount > 0);

  return (
    <div className="st-sg-page">
      {/* 1. Hero 头条区（不进卡片，复刻 ScreenMemo 呼吸感与视觉锚点） */}
      <section className="st-sg-hero">
        <div className="st-sg-hero__top">
          <h2 className="st-sg-hero__headline">
            {recordedDays > 0 ? (
              <>
                {isZh ? `${recordedDays} 天的屏幕记忆，共占 ` : `${recordedDays} days of recall · `}
                <span className="st-sg-hero__num cn-numeric">
                  <AnimatedValue value={totalParts.num} variant="pop" />
                </span>
                <span className="st-sg-hero__unit">{totalParts.unit}</span>
              </>
            ) : (
              <>
                {isZh ? '屏幕记忆共占 ' : 'Screen memory uses '}
                <span className="st-sg-hero__num cn-numeric">
                  <AnimatedValue value={totalParts.num} variant="pop" />
                </span>
                <span className="st-sg-hero__unit">{totalParts.unit}</span>
              </>
            )}
          </h2>

          <div className="st-sg-hero__status">
            {effectivePolicy.autoMaintenance && <i className="st-sg-dot-live" aria-hidden="true" />}
            <span>
              {effectivePolicy.autoMaintenance
                ? isZh
                  ? '每天自动维护'
                  : 'Daily auto-maintenance'
                : isZh
                  ? '自动维护已关闭'
                  : 'Auto-maintenance off'}
            </span>
            <span style={{ opacity: 0.45 }}>·</span>
            <span>
              {runningMaint
                ? isZh
                  ? '正在维护…'
                  : 'Running…'
                : fmtLastRun(overview.maintenance.lastRun, isZh)}
            </span>
          </div>
        </div>

        {/* 第二行：还能记多久 + 14 天门槛进度 pips */}
        <div className={`st-sg-hero__runway${lowDisk ? ' is-low' : ''}`}>
          {lowDisk && <TriangleAlert size={15} style={{ color: 'var(--st-distract)', flex: 'none' }} />}
          {runway?.kind === 'insufficient' ? (
            <>
              <span>
                {isZh
                  ? `记录满 ${MIN_HISTORY_DAYS} 天后开始估算还能记多久（已记录 ${recordedDays} 天）`
                  : `Runway estimate unlocks after ${MIN_HISTORY_DAYS} days (${recordedDays} recorded)`}
              </span>
              <span className="st-sg-pips" aria-hidden="true">
                {Array.from({ length: MIN_HISTORY_DAYS }, (_, i) => (
                  <i key={i} className={i < recordedDays ? 'is-on' : undefined} />
                ))}
              </span>
            </>
          ) : runway?.kind === 'idle' ? (
            <span>
              {isZh
                ? `最近 ${runway.windowDays} 天没有新的截屏帧，占用不会再增长。`
                : `No new frames in the last ${runway.windowDays} days.`}
            </span>
          ) : runway?.kind === 'plateau' ? (
            <span>
              {isZh ? '按当前维护策略，占用会稳定在约 ' : 'With current policy, usage will plateau around '}
              <strong className="cn-numeric">{fmtSize(runway.ceilingBytes + (appBytes - overview.frames.bytes))}</strong>
              {isZh ? '，不会写满磁盘。' : '.'}
            </span>
          ) : runway?.kind === 'days' ? (
            <span>
              {isZh ? '磁盘可用 ' : 'Available '}
              <strong className="cn-numeric">{fmtSize(disk?.freeBytes ?? 0)}</strong>
              {runway.capped
                ? isZh
                  ? '，够记 5 年以上。'
                  : ' — over 5 years of runway.'
                : isZh
                  ? `，大约还能记 ${runway.days >= 60 ? `${Math.round(runway.days / 30)} 个月` : `${runway.days} 天`}。`
                  : ` — ~${runway.days} days remaining.`}
            </span>
          ) : null}
        </div>

        {/* 第三行：速率与策略依据 */}
        {rate && (
          <p className="st-sg-hero__basis cn-numeric">
            {isZh
              ? `近 ${rate.windowDays} 天平均每天 ${fmtCount(rate.framesPerDay)} 帧、${fmtSize(rate.bytesPerDay)}；${
                  effectivePolicy.compressAfterDays > 0
                    ? `${effectivePolicy.compressAfterDays} 天后压缩`
                    : '不压缩'
                }、${
                  effectivePolicy.expireAfterDays > 0
                    ? `保留 ${effectivePolicy.expireAfterDays} 天`
                    : '永不过期'
                }${!effectivePolicy.autoMaintenance && !nothingMaintEnabled ? '（自动维护关着，要手动维护才会这样）' : ''}。`
              : `Avg ${fmtCount(rate.framesPerDay)} frames/day (${fmtSize(rate.bytesPerDay)}) over ${rate.windowDays}d.`}
          </p>
        )}

        {/* 整盘分段条（DiskBar） */}
        {disk && (
          <div className="st-sg-disk">
            <div className="st-sg-disk__bar">
              <span
                className="st-sg-disk__seg is-app"
                style={{ width: `${Math.max(1.2, (appBytes / diskTotal) * 100)}%` }}
                data-tip={`ClipFlow · ${fmtSize(appBytes)}`}
              />
              <span
                className="st-sg-disk__seg is-other"
                style={{ width: `${Math.max(1, (otherDiskBytes / diskTotal) * 100)}%` }}
                data-tip={`${isZh ? '其他文件' : 'Other files'} · ${fmtSize(otherDiskBytes)}`}
              />
              <span
                className="st-sg-disk__seg is-free"
                style={{ width: `${Math.max(1, (disk.freeBytes / diskTotal) * 100)}%` }}
                data-tip={`${isZh ? '可用空间' : 'Free'} · ${fmtSize(disk.freeBytes)}`}
              />
            </div>
            <div className="st-sg-disk__legend cn-numeric">
              <span>
                <i className="is-app" />
                ClipFlow <strong>{fmtSize(appBytes)}</strong>
                <em style={{ fontStyle: 'normal', color: 'var(--st-ink-3)' }}>
                  {' '}
                  ({isZh ? '截图' : 'frames'} {fmtSize(overview.frames.bytes)})
                </em>
              </span>
              <span>
                <i className="is-other" />
                {isZh ? '其他文件' : 'Other'} <strong>{fmtSize(otherDiskBytes)}</strong>
              </span>
              <span>
                <i className="is-free" />
                {isZh ? '可用' : 'Free'} <strong>{fmtSize(disk.freeBytes)}</strong>
              </span>
              <span style={{ marginLeft: 'auto', color: 'var(--st-ink-3)' }}>
                {isZh ? `数据所在磁盘 · 共 ${fmtSize(disk.totalBytes)}` : `Disk total ${fmtSize(disk.totalBytes)}`}
              </span>
            </div>
          </div>
        )}
      </section>

      {/* 1.5 实用维护双卡：本地文字识别与脱敏队列 × 历史原图一键转省空间 */}
      <section className="st-sg-ops">
        {/* 左卡：本地文字识别与敏感脱敏队列 */}
        <article className="st-card st-sg-op-card">
          <div className="st-sg-op-card__head">
            <span className="st-sg-op-ico is-ocr">
              <ScanText size={15} strokeWidth={1.6} />
            </span>
            <div className="st-sg-op-card__title-wrap">
              <h3 className="st-card__title">{isZh ? '本地识字与敏感脱敏' : 'Local OCR & Redaction'}</h3>
              <span className="st-card__meta">
                {ocrRunning
                  ? localOcr?.autoIdle
                    ? isZh
                      ? '空闲自动运行中 · 动鼠标即停'
                      : 'Running while idle · pauses on input'
                    : isZh
                      ? '正在补识 · 完成后自动释放内存'
                      : 'Running · releases RAM when done'
                  : ocrPending > 0 || ocrFailed > 0
                    ? isZh
                      ? '待补识帧仅保留本机，不上传云端'
                      : 'Pending frames stay strictly local'
                    : isZh
                      ? '全部截图已完成识别，可直接全文搜索'
                      : 'All frames indexed and searchable'}
              </span>
            </div>
            <div className="st-sg-op-card__actions">
              {ocrRunning ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void screenRecord.localOcrBackfillCancel().catch(notify.error)}
                >
                  {isZh ? '取消' : 'Cancel'}
                </Button>
              ) : ocrPending > 0 || ocrFailed > 0 ? (
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() =>
                    void screenRecord
                      .localOcrBackfillStart({
                        scope: 'all',
                        includeFailed: ocrPending === 0 && ocrFailed > 0,
                      })
                      .then((s) => setLiveLocalOcr(s))
                      .catch(notify.error)
                  }
                >
                  {ocrPending > 0
                    ? isZh
                      ? '立即补识'
                      : 'Run Now'
                    : isZh
                      ? '重试失败帧'
                      : 'Retry Failed'}
                </Button>
              ) : (
                <span className="st-sg-op-ready">
                  <CheckCircle2 size={14} />
                  <span>{isZh ? '已就绪' : 'Ready'}</span>
                </span>
              )}
            </div>
          </div>

          {ocrRunning ? (
            <div className="st-sg-op-progress">
              <div className="st-sg-op-progress__track">
                <div
                  className="st-sg-op-progress__fill"
                  style={{
                    width: `${
                      localOcr && localOcr.total > 0
                        ? Math.min(100, Math.max(4, Math.round((localOcr.processed / localOcr.total) * 100)))
                        : 12
                    }%`,
                  }}
                />
              </div>
              <div className="st-sg-op-progress__meta cn-numeric">
                <span>
                  {isZh ? '进度' : 'Progress'}{' '}
                  <strong>
                    <AnimatedValue value={`${localOcr?.processed ?? 0} / ${localOcr?.total ?? 0}`} />
                  </strong>
                </span>
                <span>{isZh ? `剩余待识 ${fmtCount(ocrPending)} 帧` : `${ocrPending} pending`}</span>
              </div>
            </div>
          ) : (
            <div className="st-sg-op-foot cn-numeric">
              <span>
                {ocrPending > 0
                  ? isZh
                    ? `待识别 ${fmtCount(ocrPending)} 帧`
                    : `${ocrPending} pending`
                  : isZh
                    ? '待识别 0 帧'
                    : '0 pending'}
                {ocrFailed > 0 ? (isZh ? ` · 失败 ${fmtCount(ocrFailed)} 帧` : ` · ${ocrFailed} failed`) : ''}
              </span>
              <button
                type="button"
                className="st-sg-link"
                onClick={() => void screenRecord.openSettingsWindow('privacy').catch(notify.error)}
              >
                {isZh ? '空闲触发设置' : 'Idle Settings'}
              </button>
            </div>
          )}
        </article>

        {/* 右卡：历史原图一键转省空间（有损 WebP） */}
        <article className="st-card st-sg-op-card">
          <div className="st-sg-op-card__head">
            <span className="st-sg-op-ico is-slim">
              <Minimize2 size={15} strokeWidth={1.6} />
            </span>
            <div className="st-sg-op-card__title-wrap">
              <h3 className="st-card__title">{isZh ? '历史原图转省空间' : 'Convert Legacy Originals'}</h3>
              <span className="st-card__meta">
                {recompressRunning
                  ? isZh
                    ? '顺序转有损 WebP 并刷新缩略图，不占多余内存'
                    : 'Converting sequentially to lossy WebP'
                  : recompressPreview && recompressPreview.eligibleCount > 0
                    ? isZh
                      ? `发现 ${fmtCount(recompressPreview.eligibleCount)} 张大于 220 KB 的历史原图，文字索引完全保留`
                      : `${recompressPreview.eligibleCount} legacy frames > 220 KB; OCR text preserved`
                    : isZh
                      ? '历史截图均已采用省空间格式，无需转换'
                      : 'All historical screenshots are already compact'}
              </span>
            </div>
            <div className="st-sg-op-card__actions">
              {recompressRunning ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    void screenRecord
                      .recompressLegacyCancel()
                      .then((s) => setLiveRecompress(s))
                      .catch(notify.error)
                  }
                >
                  {isZh ? '取消' : 'Cancel'}
                </Button>
              ) : recompressPreview && recompressPreview.eligibleCount > 0 ? (
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() =>
                    void screenRecord
                      .recompressLegacyStart(effectivePolicy.keepStarred)
                      .then((s) => setLiveRecompress(s))
                      .catch(notify.error)
                  }
                >
                  {isZh ? '一键转省空间' : 'Convert Now'}
                </Button>
              ) : (
                <span className="st-sg-op-ready">
                  <CheckCircle2 size={14} />
                  <span>{isZh ? '已瘦身' : 'Compact'}</span>
                </span>
              )}
            </div>
          </div>

          {recompressRunning && recompressStatus ? (
            <div className="st-sg-op-progress">
              <div className="st-sg-op-progress__track">
                <div
                  className="st-sg-op-progress__fill is-slim"
                  style={{
                    width: `${
                      recompressStatus.total > 0
                        ? Math.min(100, Math.max(4, Math.round((recompressStatus.processed / recompressStatus.total) * 100)))
                        : 10
                    }%`,
                  }}
                />
              </div>
              <div className="st-sg-op-progress__meta cn-numeric">
                <span>
                  {isZh ? '已处理' : 'Processed'}{' '}
                  <strong>
                    <AnimatedValue value={`${recompressStatus.processed} / ${recompressStatus.total}`} />
                  </strong>
                </span>
                <span>
                  {isZh ? '已腾出 ' : 'Freed '}
                  <strong>
                    <AnimatedValue value={fmtSize(recompressStatus.bytesFreed)} />
                  </strong>
                </span>
              </div>
            </div>
          ) : (
            <div className="st-sg-op-foot cn-numeric">
              <span>
                {recompressPreview && recompressPreview.eligibleCount > 0
                  ? isZh
                    ? `当前共 ${fmtSize(recompressPreview.eligibleBytes)} · 预计可腾出约 ${fmtSize(recompressPreview.estimatedSavedBytes)}`
                    : `${fmtSize(recompressPreview.eligibleBytes)} now · est. save ~${fmtSize(recompressPreview.estimatedSavedBytes)}`
                  : isZh
                    ? '新截屏默认采用省空间有损 WebP（1080p · 约 60–130 KB/帧）'
                    : 'New frames default to compact lossy WebP'}
              </span>
              {recompressPreview && (recompressPreview.starredSkipped > 0 || recompressPreview.pendingOcrSkipped > 0) && (
                <span style={{ color: 'var(--st-ink-3)' }}>
                  {[
                    recompressPreview.starredSkipped > 0
                      ? isZh
                        ? `保留收藏 ${recompressPreview.starredSkipped} 帧`
                        : `${recompressPreview.starredSkipped} starred kept`
                      : '',
                    recompressPreview.pendingOcrSkipped > 0
                      ? isZh
                        ? `待识字跳过 ${recompressPreview.pendingOcrSkipped} 帧`
                        : `${recompressPreview.pendingOcrSkipped} pending OCR`
                      : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              )}
            </div>
          )}
        </article>
      </section>

      {/* 2. 招牌整宽卡片：存储刻度（RulerCard）+ 同卡底栏维护控制 */}
      <section className="st-card st-sg-ruler">
        <div className="st-card__head" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
            <h3 className="st-card__title">{isZh ? '存储刻度' : 'Storage Ruler'}</h3>
            <span className="st-card__meta cn-numeric">
              {firstDay
                ? isZh
                  ? `每天一根柱子 · ${fmtYmdSlash(firstDay)} 第一帧到现在 · ${fmtCount(overview.frames.count)} 帧`
                  : `1 bar/day · since ${fmtYmdSlash(firstDay)} · ${fmtCount(overview.frames.count)} frames`
                : isZh
                  ? '开启视觉回溯后每天将长出一根柱子'
                  : 'Enable visual capture to start recording'}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="st-sg-range-tabs">
              {recordedDays > 30 && (
                <button
                  type="button"
                  className={`st-pill-btn${range === '30' ? ' st-pill-btn--primary' : ''}`}
                  style={{ height: 26, fontSize: 11.5 }}
                  onClick={() => setRange('30')}
                >
                  <span>{isZh ? '30 天' : '30d'}</span>
                  <span className="cn-numeric" style={{ opacity: 0.78 }}>{fmtSize(rangeTotals['30'])}</span>
                </button>
              )}
              {recordedDays > 90 && (
                <button
                  type="button"
                  className={`st-pill-btn${range === '90' ? ' st-pill-btn--primary' : ''}`}
                  style={{ height: 26, fontSize: 11.5 }}
                  onClick={() => setRange('90')}
                >
                  <span>{isZh ? '90 天' : '90d'}</span>
                  <span className="cn-numeric" style={{ opacity: 0.78 }}>{fmtSize(rangeTotals['90'])}</span>
                </button>
              )}
              <button
                type="button"
                className={`st-pill-btn${range === 'all' ? ' st-pill-btn--primary' : ''}`}
                style={{ height: 26, fontSize: 11.5 }}
                onClick={() => setRange('all')}
              >
                <span>{isZh ? `全部 ${recordedDays} 天` : `All ${recordedDays}d`}</span>
                <span className="cn-numeric" style={{ opacity: 0.78 }}>{fmtSize(rangeTotals.all)}</span>
              </button>
            </div>
            <ScreenTimeSegmented options={axisOptions} value={axisMode} onChange={setAxisMode} />
          </div>
        </div>

        {/* 图例 + 压缩/过期策略刻度标注 */}
        <div className="st-sg-ruler__legend cn-numeric">
          <span>
            <i className="k-raw" />
            {isZh ? '原图' : 'Original'}{' '}
            <strong>
              <AnimatedValue
                value={axisMode === 'bytes' ? fmtSize(overview.frames.rawBytes) : `${fmtCount(overview.frames.rawCount)} 帧`}
              />
            </strong>
          </span>
          {overview.frames.compressedCount > 0 && (
            <span>
              <i className="k-cmp" />
              {isZh ? '已压缩' : 'Compressed'}{' '}
              <strong>
                <AnimatedValue
                  value={axisMode === 'bytes' ? fmtSize(overview.frames.compressedBytes) : `${fmtCount(overview.frames.compressedCount)} 帧`}
                />
              </strong>
            </span>
          )}
          {hasMaintWork && (
            <span>
              <i className="k-hatch" />
              {isZh ? '下次维护处理' : 'Pending maintenance'}
            </span>
          )}
          {overview.frames.starredCount > 0 && (
            <span>
              ★ {isZh ? `收藏 ${fmtCount(overview.frames.starredCount)} 帧` : `${overview.frames.starredCount} starred`}
            </span>
          )}
          <div className="st-sg-ruler__marks">
            <span>
              <strong>
                {effectivePolicy.compressAfterDays > 0
                  ? isZh
                    ? `压缩 · ${effectivePolicy.compressAfterDays} 天前`
                    : `Compress > ${effectivePolicy.compressAfterDays}d`
                  : isZh
                    ? '不压缩'
                    : 'No compress'}
              </strong>
              <em>
                {effectivePolicy.compressAfterDays === 0
                  ? isZh
                    ? '保持原图不压缩'
                    : 'Keep originals uncompressed'
                  : recordedDays <= effectivePolicy.compressAfterDays
                    ? isZh
                      ? '压缩线在最早的记录之前'
                      : 'Before earliest record'
                    : isZh
                      ? `压缩至约 ${effectivePolicy.compressTargetKb} KB`
                      : `Target ~${effectivePolicy.compressTargetKb} KB`}
              </em>
            </span>
            <span>
              <strong>
                {effectivePolicy.expireAfterDays > 0
                  ? isZh
                    ? `过期 · ${effectivePolicy.expireAfterDays} 天前`
                    : `Expire > ${effectivePolicy.expireAfterDays}d`
                  : isZh
                    ? '永不过期'
                    : 'Never expire'}
              </strong>
              <em>
                {effectivePolicy.expireAfterDays > 0
                  ? isZh
                    ? `仅保留最近 ${effectivePolicy.expireAfterDays} 天`
                    : `Keep ${effectivePolicy.expireAfterDays} days`
                  : isZh
                    ? '全部记录都会留着'
                    : 'All records retained'}
              </em>
            </span>
          </div>
        </div>

        {/* 柱状刻度图区 */}
        <div
          className="st-sg-chart-wrap"
          onMouseLeave={() => setHoverColIdx(null)}
        >
          {/* 悬停浮卡（ScreenMemo 风格当日详情 + Top 3 应用占用） */}
          {hoverCol && !hoverCol.future && (
            <div className="st-sg-tip">
              <div className="st-sg-tip__head">
                <strong>
                  {fmtMd(hoverCol.day)} {fmtWeekday(hoverCol.day, isZh)}
                  {hoverCol.today ? (isZh ? ' · 今天' : ' · Today') : ''}
                </strong>
                <span className="cn-numeric" style={{ color: 'var(--st-ink-2)' }}>
                  {fmtCount(hoverCol.count)} {isZh ? '帧' : 'f'} · <strong>{fmtSize(hoverCol.bytes)}</strong>
                </span>
              </div>
              <div className="st-sg-tip__row cn-numeric">
                <span>
                  <i className="k-raw" />
                  {isZh ? '原图' : 'Original'}
                </span>
                <span>
                  {fmtCount(hoverCol.rawCount)} {isZh ? '帧' : 'f'} · {fmtSize(hoverCol.rawBytes)}
                </span>
              </div>
              {hoverCol.compressedCount > 0 && (
                <div className="st-sg-tip__row cn-numeric">
                  <span>
                    <i className="k-cmp" />
                    {isZh ? '已压缩' : 'Compressed'}
                  </span>
                  <span>
                    {fmtCount(hoverCol.compressedCount)} {isZh ? '帧' : 'f'} · {fmtSize(hoverCol.compressedBytes)}
                  </span>
                </div>
              )}
              {hoverApps.length > 0 && (
                <div className="st-sg-tip__apps">
                  {hoverApps.map((a) => {
                    const iconSrc = assetUrl(a.appIcon);
                    const bg = a.appColor || fallbackColorForName(a.appName);
                    return (
                      <div key={a.appId} className="st-sg-tip__app">
                        <span className="st-legend-dot" style={{ background: bg }} />
                        <span
                          className="st-vtl__app-ico"
                          style={{ width: 15, height: 15, background: iconSrc ? 'transparent' : bg }}
                        >
                          {iconSrc ? <img src={iconSrc} alt="" decoding="async" /> : a.appName.slice(0, 1).toUpperCase()}
                        </span>
                        <span className="cn-truncate st-sensitive" style={{ flex: 1 }}>
                          {a.appName}
                        </span>
                        <strong className="cn-numeric">{fmtSize(a.bytes)}</strong>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div className="st-sg-chart">
            {/* Y 轴 3 档刻度 */}
            <div className="st-sg-yaxis cn-numeric">
              <span>{axisMode === 'bytes' ? fmtSize(maxColVal) : fmtCount(maxColVal)}</span>
              <span>{axisMode === 'bytes' ? fmtSize(maxColVal / 2) : fmtCount(Math.round(maxColVal / 2))}</span>
              <span>0</span>
            </div>

            <div className="st-sg-bars-stage">
              <div className="st-sg-gridlines" aria-hidden="true">
                <span />
                <span />
                <span />
              </div>

              {hasFuturePads && (
                <span className="st-sg-future-note">
                  {isZh ? `记录满 ${MIN_HISTORY_DAYS} 天后显示完整的刻度和估算` : `Full scale unlocks at ${MIN_HISTORY_DAYS} days`}
                </span>
              )}

              <div
                className="st-sg-bars"
                style={{ gridTemplateColumns: `repeat(${Math.max(1, rulerCols.length)}, minmax(0, 1fr))` }}
              >
                {rulerCols.map((col, idx) => {
                  const val = axisMode === 'bytes' ? col.bytes : col.count;
                  const pct = val > 0 ? Math.max(2, (val / maxColVal) * 100) : 0;
                  const cmpVal = axisMode === 'bytes' ? col.compressedBytes : col.compressedCount;
                  const cmpShare = val > 0 ? (cmpVal / val) * 100 : 0;
                  const dimmed = hoverColIdx !== null && hoverColIdx !== idx && !col.future;
                  const showLabel =
                    !col.future &&
                    (rulerCols.length <= 16 ||
                      col.today ||
                      idx === 0 ||
                      idx % Math.max(1, Math.ceil(rulerCols.length / 8)) === 0);

                  return (
                    <button
                      key={col.day}
                      type="button"
                      className={`st-sg-col${col.future ? ' is-future' : ''}${col.today ? ' is-today' : ''}${dimmed ? ' is-dim' : ''}${hoverColIdx === idx ? ' is-hover' : ''}`}
                      onMouseEnter={() => !col.future && setHoverColIdx(idx)}
                      onClick={() => {
                        if (!col.future) {
                          st.setDayKey(col.day);
                          st.setPeriod('day');
                          st.setTab('overview');
                        }
                      }}
                      disabled={col.future}
                    >
                      <div className="st-sg-col__track">
                        {col.future ? (
                          <span className="st-sg-col__placeholder" />
                        ) : val > 0 ? (
                          <div
                            className={`st-sg-col__bar${col.willExpire ? ' is-expire' : col.willCompress ? ' is-compress' : ''}`}
                            style={{ height: `${pct}%` }}
                          >
                            {col.today && <i className="st-sg-col__cap" aria-hidden="true" />}
                            {cmpShare > 0 && (
                              <span
                                className="st-sg-col__cmp"
                                style={{ height: `${cmpShare}%` }}
                              />
                            )}
                          </div>
                        ) : col.today ? (
                          <span className="st-sg-col__cap-base" />
                        ) : null}
                      </div>
                      <span className="st-sg-col__lbl cn-numeric">
                        {showLabel ? (col.today ? (isZh ? '今天' : 'Today') : fmtMd(col.day)) : ''}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* 底部状态带 */}
              <div className="st-sg-lane cn-numeric">
                <span>
                  {isZh
                    ? `原图 · ${recordedDays} 天 · ${fmtSize(overview.frames.rawBytes)}`
                    : `Original · ${recordedDays}d · ${fmtSize(overview.frames.rawBytes)}`}
                </span>
                {overview.frames.compressedCount > 0 && (
                  <span>
                    {isZh ? `已压缩 · ${fmtSize(overview.frames.compressedBytes)}` : `Compressed · ${fmtSize(overview.frames.compressedBytes)}`}
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* 同卡下半：维护设置、实时预览与行内二次确认 */}
        <div className="st-sg-maint">
          <p className="st-sg-maint__summary">
            {isZh
              ? `当前：${
                  effectivePolicy.compressAfterDays > 0
                    ? `${effectivePolicy.compressAfterDays} 天前的截图压缩到约 ${effectivePolicy.compressTargetKb} KB（文字照样能搜到）`
                    : '截图不压缩'
                }，${
                  effectivePolicy.expireAfterDays > 0
                    ? `${effectivePolicy.expireAfterDays} 天前的记录会被删除`
                    : '记录永不过期'
                }；${effectivePolicy.keepStarred ? '收藏的截图不压缩也不删除' : '收藏的截图也照常处理'}。`
              : `Policy: ${effectivePolicy.compressAfterDays > 0 ? `compress after ${effectivePolicy.compressAfterDays}d to ~${effectivePolicy.compressTargetKb} KB` : 'no compression'}, ${effectivePolicy.expireAfterDays > 0 ? `expire after ${effectivePolicy.expireAfterDays}d` : 'keep forever'}.`}
            {policyDirty && initialPolicy && (
              <button
                type="button"
                className="st-sg-link"
                onClick={() => void updatePolicy(initialPolicy)}
              >
                {isZh ? '撤销更改' : 'Revert'}
              </button>
            )}
          </p>

          <div className="st-sg-maint__controls">
            <div className="st-sg-maint__group">
              <div className="st-sg-field">
                <span>{isZh ? '历史压缩' : 'Compress'}</span>
                <Select
                  size="sm"
                  ariaLabel={isZh ? '历史压缩' : 'Compress'}
                  value={String(effectivePolicy.compressAfterDays)}
                  onChange={(v) => void updatePolicy({ compressAfterDays: Number(v) })}
                  options={COMPRESS_OPTIONS.map((o) => ({
                    value: String(o.value),
                    label: isZh ? o.zh : o.en,
                  }))}
                />
              </div>

              <label className="st-sg-field">
                <span>{isZh ? '单张目标体积' : 'Target KB'}</span>
                <div className="st-sg-kb-input">
                  <input
                    className="st-input cn-numeric"
                    type="number"
                    min={40}
                    max={1000}
                    step={10}
                    disabled={effectivePolicy.compressAfterDays <= 0}
                    value={effectivePolicy.compressTargetKb}
                    onChange={(e) =>
                      setPolicy({
                        ...effectivePolicy,
                        compressTargetKb: Math.max(40, Math.min(1000, Number(e.target.value) || 240)),
                      })
                    }
                    onBlur={() => void updatePolicy({ compressTargetKb: effectivePolicy.compressTargetKb })}
                  />
                  <span>KB</span>
                </div>
              </label>

              <div className="st-sg-field">
                <span>{isZh ? '过期清理' : 'Expire'}</span>
                <Select
                  size="sm"
                  ariaLabel={isZh ? '过期清理' : 'Expire'}
                  value={String(effectivePolicy.expireAfterDays)}
                  onChange={(v) => void updatePolicy({ expireAfterDays: Number(v) })}
                  options={EXPIRE_OPTIONS.map((o) => ({
                    value: String(o.value),
                    label: isZh ? o.zh : o.en,
                  }))}
                />
              </div>
            </div>

            <div className="st-sg-maint__group">
              <div className="st-sg-toggle">
                <span>{isZh ? '始终保留收藏' : 'Keep starred'}</span>
                <Switch
                  checked={effectivePolicy.keepStarred}
                  label={isZh ? '始终保留收藏' : 'Keep starred'}
                  onChange={(v) => void updatePolicy({ keepStarred: v })}
                />
              </div>
              <div className="st-sg-toggle">
                <span>{isZh ? '每天自动维护' : 'Auto daily'}</span>
                <Switch
                  checked={effectivePolicy.autoMaintenance}
                  label={isZh ? '每天自动维护' : 'Auto daily'}
                  onChange={(v) => void updatePolicy({ autoMaintenance: v })}
                />
              </div>
            </div>
          </div>

          <div className="st-sg-maint__foot">
            <div className="st-sg-maint__pv cn-numeric">
              <div>
                {!preview
                  ? isZh
                    ? '正在计算…'
                    : 'Calculating…'
                  : !hasMaintWork
                    ? isZh
                      ? '没有需要处理的记录'
                      : 'Nothing to process'
                    : isZh
                      ? `下次维护：${[
                          preview.compressCount > 0
                            ? `压缩 ${fmtCount(preview.compressCount)} 帧（${fmtSize(preview.compressBytes)}）`
                            : '',
                          preview.expireCount > 0
                            ? `删除 ${fmtCount(preview.expireCount)} 帧（${fmtSize(preview.expireBytes)}）`
                            : '',
                          preview.expireStarredKept > 0
                            ? `保留收藏 ${fmtCount(preview.expireStarredKept)} 帧`
                            : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}`
                      : `Next run: ${preview.compressCount} compress, ${preview.expireCount} delete`}
              </div>
              <span style={{ color: 'var(--st-ink-3)', fontSize: 11.5 }}>
                {fmtLastRun(overview.maintenance.lastRun, isZh)}
              </span>
            </div>

            <button
              type="button"
              className="st-pill-btn"
              disabled={nothingMaintEnabled || runningMaint}
              onClick={() => void handleRunMaintenance()}
            >
              <RefreshCw size={13} />
              <span>{runningMaint ? (isZh ? '正在维护…' : 'Running…') : isZh ? '立即维护' : 'Maintain now'}</span>
            </button>
          </div>

          {confirmExpire && preview && preview.expireCount > 0 && (
            <div className="st-sg-confirm" role="alert">
              <TriangleAlert size={15} style={{ color: 'var(--st-distract)', flex: 'none' }} />
              <span>
                {isZh
                  ? `将永久删除 ${fmtCount(preview.expireCount)} 帧过期截图（${fmtSize(preview.expireBytes)}），删除后无法恢复。`
                  : `Permanently delete ${preview.expireCount} expired frames (${fmtSize(preview.expireBytes)})?`}
              </span>
              <button type="button" className="st-pill-btn" onClick={() => setConfirmExpire(false)}>
                {isZh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                className="st-pill-btn"
                style={{ background: 'var(--st-distract)', color: '#fff', borderColor: 'transparent' }}
                disabled={runningMaint}
                onClick={() => void handleRunMaintenance()}
              >
                {isZh ? `删除 ${fmtCount(preview.expireCount)} 帧并维护` : 'Delete & run'}
              </button>
            </div>
          )}
        </div>
      </section>

      {/* 3. 两栏：左「每一个字节」× 右「设备与位置（自定义图片保存位置）」+「一周里的记录时段」 */}
      <section className="st-sg-mid">
        {/* 左：每一个字节 */}
        <article className="st-card">
          <div className="st-card__head">
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
              <h3 className="st-card__title">{isZh ? '每一个字节' : 'Every Byte'}</h3>
              <span className="st-card__meta cn-numeric">
                {isZh
                  ? `一共 ${fmtSize(overview.footprint.totalBytes)} · 条长按占比，从 0 开始`
                  : `Total ${fmtSize(overview.footprint.totalBytes)}`}
              </span>
            </div>
          </div>

          <div className="st-sg-fp-list">
            {footprintRows.map((row) => {
              const barPct = overview.footprint.totalBytes > 0 ? (row.bytes / overview.footprint.totalBytes) * 100 : 0;
              const clearedBytes = row.clearable ? clearedMap[row.clearable] : undefined;
              return (
                <div key={row.key} className="st-sg-fp-row">
                  <span className="st-legend-dot" style={{ background: row.color }} />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--st-ink)' }}>{row.label}</div>
                    <div className="cn-truncate" style={{ fontSize: 11, color: 'var(--st-ink-3)' }}>
                      {clearedBytes && clearedBytes > 0
                        ? isZh
                          ? `已腾出 ${fmtSize(clearedBytes)}`
                          : `Freed ${fmtSize(clearedBytes)}`
                        : row.desc}
                    </div>
                  </div>
                  <div className="st-bar-track" style={{ height: 5 }}>
                    <div
                      className="st-bar-fill"
                      style={{ width: `${row.bytes > 0 ? Math.max(1.5, barPct) : 0}%`, background: row.color }}
                    />
                  </div>
                  <strong className="cn-numeric" style={{ fontSize: 12, textAlign: 'right', whiteSpace: 'nowrap' }}>
                    {fmtSize(row.bytes)}
                  </strong>
                  <span className="cn-numeric" style={{ fontSize: 11, color: 'var(--st-ink-3)', textAlign: 'right', minWidth: 44 }}>
                    {(row.tenthPct / 10).toFixed(1)}%
                  </span>
                  <div style={{ textAlign: 'right', minWidth: 46 }}>
                    {row.clearable && row.bytes > 0 && (
                      <button
                        type="button"
                        className="st-pill-btn"
                        style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                        disabled={clearingKind === row.clearable}
                        onClick={() => void handleClearCache(row.clearable!)}
                      >
                        {isZh ? '清空' : 'Clear'}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {overview.footprint.tempBytes +
            overview.footprint.exportsBytes +
            overview.footprint.iconsCacheBytes +
            (overview.footprint.thumbsCacheBytes ?? 0) >
            0 && (
            <div className="st-sg-fp-foot cn-numeric">
              <Sparkles size={12} style={{ color: 'var(--st-flow)' }} />
              <span>
                {isZh
                  ? `可随时清理缓存与导出共 ${fmtSize(
                      overview.footprint.tempBytes +
                        overview.footprint.exportsBytes +
                        overview.footprint.iconsCacheBytes +
                        (overview.footprint.thumbsCacheBytes ?? 0),
                    )}`
                  : `Clearable caches: ${fmtSize(
                      overview.footprint.tempBytes +
                        overview.footprint.exportsBytes +
                        overview.footprint.iconsCacheBytes +
                        (overview.footprint.thumbsCacheBytes ?? 0),
                    )}`}
              </span>
            </div>
          )}
        </article>

        {/* 右栏：设备与位置（含自定义图片保存位置）+ 一周里的记录时段 */}
        <div className="st-sg-side">
          <article className="st-card">
            <div className="st-card__head">
              <h3 className="st-card__title">{isZh ? '设备与位置' : 'Device & Locations'}</h3>
            </div>

            <div className="st-sg-dev-list">
              <div className="st-sg-dev-row">
                <Monitor size={15} style={{ color: 'var(--st-ink-3)', flex: 'none' }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="st-sensitive cn-truncate" style={{ fontSize: 12.5, fontWeight: 600 }}>
                    {overview.deviceName}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--st-ink-3)' }}>{overview.platformLabel}</div>
                </div>
                <span className="cn-numeric" style={{ fontSize: 12, color: 'var(--st-ink-2)' }}>
                  {fmtCount(overview.frames.count)} {isZh ? '帧' : 'frames'}
                </span>
              </div>

              <div className="st-sg-dev-row">
                <Layers size={15} style={{ color: 'var(--st-ink-3)', flex: 'none' }} />
                <span style={{ flex: 1, fontSize: 12.5, fontWeight: 600 }}>
                  {isZh ? '全部截图' : 'All Screenshots'}
                </span>
                <span className="cn-numeric" style={{ fontSize: 12, color: 'var(--st-ink-2)' }}>
                  {fmtCount(overview.frames.count)} {isZh ? '帧' : 'f'} · <strong>{fmtSize(overview.frames.bytes)}</strong>
                </span>
              </div>

              {/* 自定义图片保存位置（核心新增能力） */}
              <div className="st-sg-loc-box">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <FolderCog size={15} style={{ color: 'var(--st-flow)', flex: 'none' }} />
                  <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                    {isZh ? '图片保存位置' : 'Screenshot Folder'}
                  </span>
                  {overview.isCustomFramesDir && (
                    <span
                      className="st-stage-chip"
                      style={{ background: 'var(--st-flow-soft)', color: 'var(--st-flow)' }}
                    >
                      {isZh ? '已自定义' : 'Custom'}
                    </span>
                  )}
                </div>
                <div className="st-sg-path" data-tip={overview.framesDir} dir="ltr">
                  {framesSplit.head && <span className="st-sg-path__head">{framesSplit.head}</span>}
                  <span className="st-sg-path__tail">{framesSplit.tail}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="st-pill-btn st-pill-btn--primary"
                    style={{ height: 25, fontSize: 11.5 }}
                    disabled={movingDir}
                    onClick={() => void handlePickCaptureDir()}
                  >
                    <FolderCog size={12} />
                    <span>{movingDir ? (isZh ? '迁移中…' : 'Moving…') : isZh ? '更改位置…' : 'Change…'}</span>
                  </button>
                  <button
                    type="button"
                    className="st-pill-btn"
                    style={{ height: 25, fontSize: 11.5 }}
                    onClick={() => void screenRecord.openFramesDir().catch(notify.error)}
                  >
                    <FolderOpen size={12} />
                    <span>{isZh ? '打开' : 'Open'}</span>
                  </button>
                  {overview.isCustomFramesDir && (
                    <button
                      type="button"
                      className="st-pill-btn"
                      style={{ height: 25, fontSize: 11.5 }}
                      disabled={movingDir}
                      onClick={() => void handleResetCaptureDir()}
                    >
                      <RotateCcw size={11} />
                      <span>{isZh ? '恢复默认' : 'Reset'}</span>
                    </button>
                  )}
                </div>
              </div>

              {/* 数据目录位置 */}
              <div className="st-sg-dev-row">
                <HardDrive size={15} style={{ color: 'var(--st-ink-3)', flex: 'none' }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 12, fontWeight: 600 }}>{isZh ? '数据目录' : 'Data Folder'}</div>
                  <div className="st-sg-path" data-tip={overview.dataDir} dir="ltr">
                    {dataSplit.head && <span className="st-sg-path__head">{dataSplit.head}</span>}
                    <span className="st-sg-path__tail">{dataSplit.tail}</span>
                  </div>
                </div>
                <button
                  type="button"
                  className="st-pill-btn"
                  style={{ height: 25, fontSize: 11.5 }}
                  onClick={() => void system.openFolder('data').catch(notify.error)}
                >
                  {isZh ? '打开' : 'Open'}
                </button>
              </div>
            </div>
          </article>

          {/* 一周里的记录时段（7×24 Punchcard） */}
          <article className="st-card">
            <div className="st-card__head">
              <h3 className="st-card__title">{isZh ? '一周里的记录时段' : 'Recording Hours'}</h3>
              <span className="st-card__meta cn-numeric">
                {hoverPunch
                  ? `${(isZh ? WEEKDAYS_ZH : WEEKDAYS_EN)[hoverPunch.w]} ${String(hoverPunch.h).padStart(2, '0')}:00 · ${fmtCount(punch.grid[hoverPunch.w]![hoverPunch.h]!.count)} ${isZh ? '帧' : 'f'}`
                  : isZh
                    ? '全部历史 7×24h'
                    : 'All-time 7×24h'}
              </span>
            </div>

            <div className="st-sg-punch" onMouseLeave={() => setHoverPunch(null)}>
              {/* 顶部每小时合计微柱 */}
              <div className="st-sg-punch__top">
                <span />
                <div className="st-sg-punch__bars">
                  {punch.hourTotals.map((ht, h) => (
                    <span
                      key={h}
                      style={{
                        height: `${ht.count > 0 ? Math.max(12, Math.round((ht.count / punch.maxHourCount) * 100)) : 4}%`,
                        opacity: ht.count > 0 ? 0.72 : 0.16,
                      }}
                    />
                  ))}
                </div>
              </div>

              {/* 7 行 × 24 格 */}
              {punch.grid.map((row, w) => (
                <div key={w} className="st-sg-punch__row">
                  <span className="st-sg-punch__wd">{(isZh ? WEEKDAYS_ZH : WEEKDAYS_EN)[w]}</span>
                  <div className="st-sg-punch__cells">
                    {row.map((cell, h) => {
                      const isNow = w === nowWd && h === nowHr;
                      return (
                        <span
                          key={h}
                          className={`st-sg-punch__cell s-${cell.shade}${isNow ? ' is-now' : ''}`}
                          onMouseEnter={() => setHoverPunch({ w, h })}
                        />
                      );
                    })}
                  </div>
                </div>
              ))}

              <div className="st-sg-punch__axis cn-numeric">
                <span />
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>00</span>
                  <span>06</span>
                  <span>12</span>
                  <span>18</span>
                  <span>23</span>
                </div>
              </div>
            </div>
          </article>
        </div>
      </section>

      {/* 4. 底部整宽：「按应用」占用账本（AppLedger） */}
      <section className="st-card">
        <div className="st-card__head">
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
            <h3 className="st-card__title">{isZh ? '按应用' : 'By App'}</h3>
            <span className="st-card__meta cn-numeric">
              {isZh
                ? `${overview.apps.length} 个应用 · 截图共 ${fmtSize(overview.frames.bytes)}`
                : `${overview.apps.length} apps · ${fmtSize(overview.frames.bytes)}`}
            </span>
          </div>
          <button
            type="button"
            className="st-pill-btn"
            style={{ height: 25, fontSize: 11.5 }}
            onClick={() => st.setTab('apps')}
          >
            <span>{isZh ? '在应用页查看 →' : 'Open Apps →'}</span>
          </button>
        </div>

        {overview.apps.length === 0 ? (
          <div className="st-empty" style={{ padding: '24px 12px' }}>
            <span className="st-empty__sub">{isZh ? '暂无截屏帧记录' : 'No frames recorded yet'}</span>
          </div>
        ) : (
          <div className="st-sg-ledger">
            <div className="st-sg-ledger__head">
              <span>{isZh ? '应用' : 'App'}</span>
              <span style={{ textAlign: 'right' }}>{isZh ? '占用' : 'Size'}</span>
              <span>{isZh ? '占比' : 'Share'}</span>
              <span style={{ textAlign: 'right' }}>{isZh ? '帧数' : 'Frames'}</span>
              <span>{isZh ? '近 30 天' : 'Last 30d'}</span>
            </div>

            {headLedgerApps.map((app) => {
              const iconSrc = assetUrl(app.iconRelPath);
              const color = app.dominantColor || stageColorVar(app.defaultStage) || fallbackColorForName(app.displayName);
              const sharePct = (app.bytes / totalAppLedgerBytes) * 100;
              const maxSpark = Math.max(1, ...app.spark30d);
              return (
                <button
                  key={app.appId}
                  type="button"
                  className="st-sg-ledger__row"
                  onClick={() => onSelectApp?.(app.appId)}
                >
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    <span
                      className="st-vtl__app-ico"
                      style={{ width: 18, height: 18, background: iconSrc ? 'transparent' : color }}
                    >
                      {iconSrc ? <img src={iconSrc} alt="" decoding="async" /> : app.displayName.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="st-sensitive cn-truncate" style={{ fontWeight: 500 }}>
                      {app.displayName}
                    </span>
                  </span>
                  <strong className="cn-numeric" style={{ textAlign: 'right' }}>
                    {fmtSize(app.bytes)}
                  </strong>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                    <span className="st-bar-track" style={{ height: 4, flex: 1 }}>
                      <span
                        className="st-bar-fill"
                        style={{ width: `${Math.max(2, sharePct)}%`, background: color }}
                      />
                    </span>
                    <span className="cn-numeric" style={{ fontSize: 11, color: 'var(--st-ink-3)', minWidth: 36, textAlign: 'right' }}>
                      {sharePct >= 0.1 ? `${sharePct.toFixed(1)}%` : '<0.1%'}
                    </span>
                  </span>
                  <span className="cn-numeric" style={{ textAlign: 'right', color: 'var(--st-ink-2)' }}>
                    {fmtCount(app.count)}
                  </span>
                  <span className="st-sparkline" style={{ height: 16 }} aria-hidden="true">
                    {app.spark30d.map((v, i) => {
                      const isLatest = i === app.spark30d.length - 1;
                      const h = v > 0 ? Math.max(18, Math.round((Math.log1p(v) / Math.log1p(maxSpark)) * 100)) : 8;
                      return (
                        <span
                          key={i}
                          className="st-spark-bar"
                          style={{
                            height: `${h}%`,
                            background: v > 0 ? (isLatest ? 'var(--st-distract)' : color) : 'var(--st-hover)',
                            opacity: v > 0 ? (isLatest ? 1 : 0.72) : 0.35,
                          }}
                        />
                      );
                    })}
                  </span>
                </button>
              );
            })}

            {hiddenAppCount > 0 && (
              <>
                <Collapsible open={appsExpanded}>
                  <div style={{ display: 'flex', flexDirection: 'column' }}>
                    {extraLedgerApps.map((app) => {
                      const iconSrc = assetUrl(app.iconRelPath);
                      const color = app.dominantColor || stageColorVar(app.defaultStage) || fallbackColorForName(app.displayName);
                      const sharePct = (app.bytes / totalAppLedgerBytes) * 100;
                      const maxSpark = Math.max(1, ...app.spark30d);
                      return (
                        <button
                          key={app.appId}
                          type="button"
                          className="st-sg-ledger__row"
                          onClick={() => onSelectApp?.(app.appId)}
                        >
                          <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                            <span
                              className="st-vtl__app-ico"
                              style={{ width: 18, height: 18, background: iconSrc ? 'transparent' : color }}
                            >
                              {iconSrc ? <img src={iconSrc} alt="" decoding="async" /> : app.displayName.slice(0, 1).toUpperCase()}
                            </span>
                            <span className="st-sensitive cn-truncate" style={{ fontWeight: 500 }}>
                              {app.displayName}
                            </span>
                          </span>
                          <strong className="cn-numeric" style={{ textAlign: 'right' }}>
                            {fmtSize(app.bytes)}
                          </strong>
                          <span style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                            <span className="st-bar-track" style={{ height: 4, flex: 1 }}>
                              <span
                                className="st-bar-fill"
                                style={{ width: `${Math.max(2, sharePct)}%`, background: color }}
                              />
                            </span>
                            <span className="cn-numeric" style={{ fontSize: 11, color: 'var(--st-ink-3)', minWidth: 36, textAlign: 'right' }}>
                              {sharePct >= 0.1 ? `${sharePct.toFixed(1)}%` : '<0.1%'}
                            </span>
                          </span>
                          <span className="cn-numeric" style={{ textAlign: 'right', color: 'var(--st-ink-2)' }}>
                            {fmtCount(app.count)}
                          </span>
                          <span className="st-sparkline" style={{ height: 16 }} aria-hidden="true">
                            {app.spark30d.map((v, i) => {
                              const isLatest = i === app.spark30d.length - 1;
                              const h = v > 0 ? Math.max(18, Math.round((Math.log1p(v) / Math.log1p(maxSpark)) * 100)) : 8;
                              return (
                                <span
                                  key={i}
                                  className="st-spark-bar"
                                  style={{
                                    height: `${h}%`,
                                    background: v > 0 ? (isLatest ? 'var(--st-distract)' : color) : 'var(--st-hover)',
                                    opacity: v > 0 ? (isLatest ? 1 : 0.72) : 0.35,
                                  }}
                                />
                              );
                            })}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </Collapsible>
                <button
                  type="button"
                  className="st-sg-ledger__more"
                  aria-expanded={appsExpanded}
                  onClick={() => setAppsExpanded((v) => !v)}
                >
                  <span className="cn-chevron" data-open={appsExpanded}>
                    <ChevronDown size={13} strokeWidth={1.5} />
                  </span>
                  <span>
                    {appsExpanded
                      ? isZh
                        ? '收起其余应用'
                        : 'Collapse'
                      : isZh
                        ? `展开其余 ${hiddenAppCount} 个应用`
                        : `Show ${hiddenAppCount} more apps`}
                  </span>
                </button>
              </>
            )}
          </div>
        )}
      </section>

      {/* 三态目录切换确认弹框：明确区分「迁移并切换」「仅新图切换」「取消（零变更）」（P3-02） */}
      <RadixDialog.Root open={dirMovePrompt !== null} onOpenChange={(next) => !next && setDirMovePrompt(null)}>
        <RadixDialog.Portal>
          <RadixDialog.Overlay className="cn-dialog-overlay" />
          <RadixDialog.Content className="cn-dialog" aria-describedby={undefined} style={{ maxWidth: 440 }}>
            <RadixDialog.Title style={{ margin: '0 0 8px', fontSize: 15, fontWeight: 600 }}>
              {dirMovePrompt?.mode === 'reset'
                ? isZh
                  ? '恢复默认保存位置'
                  : 'Restore default folder'
                : isZh
                  ? '切换截图保存位置'
                  : 'Change screenshot folder'}
            </RadixDialog.Title>
            <p style={{ margin: '0 0 16px', fontSize: 12.5, lineHeight: 1.55, color: 'var(--st-ink-2)' }}>
              {dirMovePrompt?.mode === 'reset'
                ? isZh
                  ? `当前共有 ${fmtCount(overview.frames.count)} 帧（${fmtSize(overview.frames.bytes)}）。请选择是否将自定义目录中的旧截图一并迁回默认目录；点击「取消」不会做任何改动。`
                  : `You have ${overview.frames.count} frames (${fmtSize(overview.frames.bytes)}). Choose whether to move existing frames back to the default folder, or cancel to keep everything unchanged.`
                : isZh
                  ? `目标位置：${dirMovePrompt?.pickedDir ?? ''}。当前共有 ${fmtCount(overview.frames.count)} 帧（${fmtSize(overview.frames.bytes)}），可选择同步迁移旧图或仅对新图生效；点击「取消」不会做任何改动。`
                  : `Target folder: ${dirMovePrompt?.pickedDir ?? ''}. Choose whether to migrate existing ${overview.frames.count} frames or apply to new frames only. Cancel makes no changes.`}
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
              <Button variant="ghost" size="sm" onClick={() => setDirMovePrompt(null)}>
                {isZh ? '取消' : 'Cancel'}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  const cur = dirMovePrompt;
                  setDirMovePrompt(null);
                  if (cur) void executeCaptureDirChange(cur.mode, cur.pickedDir, false);
                }}
              >
                {isZh ? '仅新截图生效' : 'New frames only'}
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  const cur = dirMovePrompt;
                  setDirMovePrompt(null);
                  if (cur) void executeCaptureDirChange(cur.mode, cur.pickedDir, true);
                }}
              >
                {dirMovePrompt?.mode === 'reset'
                  ? isZh
                    ? '迁回默认目录'
                    : 'Move back'
                  : isZh
                    ? '迁移已有截图'
                    : 'Migrate existing'}
              </Button>
            </div>
          </RadixDialog.Content>
        </RadixDialog.Portal>
      </RadixDialog.Root>
    </div>
  );
}
