// 「设置 → 屏幕时间」统一配置面板（Apple macOS Grouped Inset Settings，纯中文人话文案，无独立设置窗重复配置）。

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BarChart3, Bell, ExternalLink, Loader2, Pause, Play, Radar, RotateCcw, Sparkles } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { broadcast, useEvent } from '@/lib/events';
import { screenRecord } from '@/lib/ipc';
import type {
  LocalOcrBackfillStatus,
  ProbeSlotStatus,
  PulseCollectConfig,
  ReportPeriodKind,
  ScreenTimeUiMode,
  Settings,
  SrAiHealthReport,
} from '@/lib/types';
import { Button, Collapsible, Segmented, Select, Switch } from '@/ui/controls';
import { notify } from '@/ui/overlays';
import { todayDayKey } from '@/views/screen-time/format';
import { lastWeekMondayKey } from '@/views/screen-time/report/reportFormat';
import { ScreenTimeReportModal } from '@/views/screen-time/report/ScreenTimeReportModal';

import { DEFAULT_SR_NOTIFICATIONS, requestIslandNotificationsTab } from './IslandNotificationsPane';
import { Group, Row } from './settingsParts';

type QualityTier = 'compact' | 'high' | 'lossless';
type DedupeLevel = 'off' | 'loose' | 'balanced' | 'strict';
type SegmentLen = '300' | '900' | '1800';

const DEFAULT_PULSE_CONFIG: PulseCollectConfig = {
  enabled: true,
  activity: true,
  idle: true,
  cpuMem: true,
  gpuVram: true,
  netDisk: true,
  audioOut: true,
  audioIn: false,
  media: true,
  batteryPower: true,
};

const PULSE_TRACK_ROWS: {
  key: keyof Omit<PulseCollectConfig, 'enabled'>;
  zh: string;
  en: string;
  descZh: string;
  descEn: string;
}[] = [
  { key: 'activity', zh: '应用与窗口', en: 'Apps & Windows', descZh: '记录前台软件和窗口标题变化', descEn: 'Track active applications and window titles' },
  { key: 'idle', zh: '离开状态', en: 'Idle Detection', descZh: '识别长时间无操作或锁屏状态', descEn: 'Detect idle and lock states' },
  { key: 'cpuMem', zh: 'CPU 与内存', en: 'CPU & Memory', descZh: '采样处理器与内存占用曲线', descEn: 'Sample CPU and memory usage' },
  { key: 'gpuVram', zh: 'GPU 与显存', en: 'GPU & VRAM', descZh: '采样显卡负载与显存占用', descEn: 'Sample GPU load and VRAM usage' },
  { key: 'netDisk', zh: '网络与磁盘', en: 'Network & Disk', descZh: '采样网络吞吐与磁盘读写速率', descEn: 'Sample network throughput and disk I/O' },
  { key: 'audioOut', zh: '扬声器输出', en: 'Speaker Output', descZh: '识别外放音频电平变化', descEn: 'Track speaker audio activity' },
  { key: 'audioIn', zh: '麦克风输入', en: 'Microphone Input', descZh: '识别会议或语音通话麦克风状态（不录音）', descEn: 'Track microphone active state (no audio recorded)' },
  { key: 'media', zh: '正在播放媒体', en: 'Now Playing Media', descZh: '记录媒体播放曲目与状态', descEn: 'Track currently playing media' },
  { key: 'batteryPower', zh: '电池与供电', en: 'Battery & Power', descZh: '记录电量与插电状态变化', descEn: 'Track battery level and AC power state' },
];

function slotStatusText(slot: ProbeSlotStatus | undefined, isZh: boolean): string {
  if (!slot) return isZh ? '未检测' : 'Not tested';
  switch (slot.state) {
    case 'ready':
      return slot.latencyMs !== null ? `${isZh ? '可用' : 'Ready'} (${slot.latencyMs}ms)` : isZh ? '可用' : 'Ready';
    case 'degraded':
      return isZh ? '降级运行' : 'Degraded';
    case 'error':
      return isZh ? '不可用' : 'Unavailable';
    case 'offline':
      return isZh ? '离线' : 'Offline';
    case 'unconfigured':
      return isZh ? '未配置' : 'Not set';
    default:
      return isZh ? '未检测' : 'Untested';
  }
}

export function ScreenRecordSettingsGroups({
  settings,
  set,
  onJumpSection,
  onReplayOnboarding,
}: {
  settings: Settings;
  set: (mutate: (draft: Settings) => void) => void;
  onJumpSection: (target: 'ai' | 'ocr') => void;
  onReplayOnboarding?: () => void;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const qc = useQueryClient();

  const sr = settings.screenRecord;
  const qualityTier: QualityTier =
    sr?.imageQualityTier === 'high' || sr?.imageQualityTier === 'lossless' ? sr.imageQualityTier : 'compact';
  const dedupe: DedupeLevel =
    sr?.dedupeSensitivity === 'off' || sr?.dedupeSensitivity === 'loose' || sr?.dedupeSensitivity === 'strict'
      ? sr.dedupeSensitivity
      : 'balanced';

  const modelOptions = useMemo(() => {
    const list = settings.ai.providers
      .filter((p) => p.enabled)
      .flatMap((p) => p.models.map((m) => ({ value: `${p.id}/${m}`, label: `${p.name} · ${m}` })));
    return [{ value: '', label: isZh ? '跟随主 AI 默认模型' : 'Follow default AI model' }, ...list];
  }, [settings.ai.providers, isZh]);

  const pulseQuery = useQuery({
    queryKey: ['sr-pulse-config'],
    queryFn: () => screenRecord.pulseConfigGet(),
  });
  const pulseCfg = pulseQuery.data ?? DEFAULT_PULSE_CONFIG;

  const healthQuery = useQuery({
    queryKey: ['sr-ai-health'],
    queryFn: () => screenRecord.aiHealthSnapshot(),
  });
  const [liveHealth, setLiveHealth] = useState<SrAiHealthReport | null>(null);
  const [probing, setProbing] = useState(false);
  const health = liveHealth ?? healthQuery.data ?? null;

  const localOcrQuery = useQuery({
    queryKey: ['sr-local-ocr-status', 'all'],
    queryFn: () => screenRecord.localOcrStatus(null),
    staleTime: 0,
  });
  const [liveLocalOcr, setLiveLocalOcr] = useState<LocalOcrBackfillStatus | null>(null);
  const [ocrActionBusy, setOcrActionBusy] = useState(false);
  const [reportModal, setReportModal] = useState<{
    open: boolean;
    kind: ReportPeriodKind;
    anchorDayKey: string | null;
  }>({ open: false, kind: 'week', anchorDayKey: null });
  const ocrEventSeqRef = useRef<number>(0);
  const localOcr = liveLocalOcr ?? localOcrQuery.data ?? null;

  useEvent('screen-record-local-ocr-progress', (st) => {
    if (st.scope === 'day' && st.dayKey) return;
    ocrEventSeqRef.current += 1;
    setLiveLocalOcr(st);
    qc.setQueryData(['sr-local-ocr-status', 'all'], st);
  });

  useEvent('screen-record-changed', (scope) => {
    if (scope === null || scope === 'frames') {
      void qc.invalidateQueries({ queryKey: ['sr-local-ocr-status', 'all'] });
    }
  });

  const startLocalOcr = async (includeFailed = false) => {
    if (ocrActionBusy) return;
    setOcrActionBusy(true);
    const seqAtCall = ocrEventSeqRef.current;
    try {
      const st = await screenRecord.localOcrBackfillStart({ scope: 'all', includeFailed });
      if (ocrEventSeqRef.current === seqAtCall) {
        setLiveLocalOcr(st);
        qc.setQueryData(['sr-local-ocr-status', 'all'], st);
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setOcrActionBusy(false);
    }
  };

  const pauseLocalOcr = async () => {
    if (ocrActionBusy) return;
    setOcrActionBusy(true);
    const seqAtCall = ocrEventSeqRef.current;
    try {
      const st = await screenRecord.localOcrBackfillCancel();
      if (ocrEventSeqRef.current === seqAtCall) {
        setLiveLocalOcr(st);
        qc.setQueryData(['sr-local-ocr-status', 'all'], st);
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setOcrActionBusy(false);
    }
  };

  const ocrRunning = Boolean(localOcr?.running);
  const ocrAutoIdle = Boolean(localOcr?.running && localOcr?.autoIdle);
  const ocrPending = localOcr?.pendingCount ?? 0;
  const ocrFailed = localOcr?.failedCount ?? 0;
  const ocrPaused = Boolean(!ocrRunning && localOcr?.paused && (ocrPending > 0 || ocrFailed > 0));
  const ocrTotal = localOcr
    ? Math.max(
        localOcr.batchTotal ?? 0,
        localOcr.total ?? 0,
        (localOcr.batchDone ?? localOcr.processed ?? 0) + ocrPending,
      )
    : 0;
  const ocrDone = localOcr ? Math.min(ocrTotal, localOcr.batchDone ?? localOcr.processed ?? 0) : 0;
  const ocrPct = ocrTotal > 0 ? Math.min(100, Math.round((ocrDone / ocrTotal) * 100)) : 0;

  const updatePulse = async (patch: Partial<PulseCollectConfig>) => {
    const next: PulseCollectConfig = { ...pulseCfg, ...patch };
    qc.setQueryData(['sr-pulse-config'], next);
    try {
      const saved = await screenRecord.pulseConfigSet(next);
      qc.setQueryData(['sr-pulse-config'], saved);
    } catch (err) {
      qc.setQueryData(['sr-pulse-config'], pulseCfg);
      notify.error(err);
    }
  };

  const runProbe = async () => {
    if (probing) return;
    setProbing(true);
    try {
      const report = await screenRecord.probeAi('all');
      setLiveHealth(report);
      qc.setQueryData(['sr-ai-health'], report);
      notify.success(isZh ? '连通性检测完成' : 'Health check complete');
    } catch (err) {
      notify.error(err);
    } finally {
      setProbing(false);
    }
  };

  const qualityDesc =
    qualityTier === 'compact'
      ? isZh
        ? '最长边 1920px · 有损 WebP，单张约 60–130 KB，文字清晰且省硬盘'
        : 'Max 1920px · Lossy WebP (~60–130 KB/frame)'
      : qualityTier === 'high'
        ? isZh
          ? '原生分辨率 · 高画质有损 WebP，单张约 180–320 KB'
          : 'Native resolution · High lossy WebP (~180–320 KB/frame)'
        : isZh
          ? '原生分辨率 · 无损原图，单张约 1–4 MB，占用硬盘较多'
          : 'Native resolution · Lossless (~1–4 MB/frame)';

  const segDurationStr: SegmentLen =
    sr?.segmentDurationSecs === 900 ? '900' : sr?.segmentDurationSecs === 1800 ? '1800' : '300';

  return (
    <>
      {/* 1. 记录与画质 */}
      <Group
        id="screenRecord"
        title={isZh ? '屏幕时间' : 'Screen Time'}
        note={
          isZh
            ? '所有时间统计与截屏默认仅保存在本机。保存位置、历史原图瘦身与待识别队列请在「屏幕时间 → 存储」中管理。'
            : 'All activity data and screenshots stay local by default. Manage storage folder, legacy recompression, and OCR queue in Screen Time → Storage.'
        }
      >
        <Row
          title={isZh ? '界面模式' : 'Interface Mode'}
          desc={
            isZh
              ? '完整工作台保留全部统计与工具；切换为「简洁模式」后，在主窗口点击屏幕时间会直接弹出 1:1 macOS 极简独立窗口（两者共用同一份数据）'
              : 'Full workspace keeps all panels; Simple Mode opens a clean standalone window when clicking Screen Time (shared local database)'
          }
        >
          <Segmented
            value={(sr?.uiMode ?? 'full') as ScreenTimeUiMode}
            options={[
              { value: 'full' as ScreenTimeUiMode, label: isZh ? '完整工作台' : 'Full' },
              { value: 'simple' as ScreenTimeUiMode, label: isZh ? '简洁模式' : 'Simple' },
            ]}
            onChange={(v) => set((d) => void (d.screenRecord.uiMode = v))}
          />
        </Row>

        <Row
          title={isZh ? '独立窗口' : 'Standalone Window'}
          desc={isZh ? '在单独窗口查看屏幕时间或直接打开存储管理' : 'Open Screen Time or storage management in a standalone window'}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Button size="sm" icon={ExternalLink} onClick={() => void screenRecord.openWindow('storage').catch(notify.error)}>
              {isZh ? '存储管理' : 'Storage'}
            </Button>
            <Button
              size="sm"
              icon={ExternalLink}
              onClick={() =>
                void (
                  (sr?.uiMode ?? 'full') === 'simple'
                    ? screenRecord.openSimpleWindow('day')
                    : screenRecord.openWindow('overview')
                ).catch(notify.error)
              }
            >
              {(sr?.uiMode ?? 'full') === 'simple'
                ? isZh
                  ? '打开简洁窗口'
                  : 'Open Simple'
                : isZh
                  ? '打开工作台'
                  : 'Open'}
            </Button>
            {(sr?.uiMode ?? 'full') === 'simple' && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void screenRecord.toggleResumeWindow().catch(notify.error)}
              >
                {isZh ? '唤回浮层' : 'Resume'}
              </Button>
            )}
          </div>
        </Row>

        <Row
          title={isZh ? '周报与月报' : 'Weekly & Monthly Reports'}
          desc={
            isZh
              ? '查看每周 / 每月屏幕时间与键鼠印记，支持隐藏应用名导出高清长图或卡片 PNG（简洁模式统一在此查看）'
              : 'Review weekly/monthly highlights with privacy-safe PNG export (Simple Mode reports live here)'
          }
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <Button
              size="sm"
              icon={BarChart3}
              onClick={() =>
                setReportModal({ open: true, kind: 'week', anchorDayKey: lastWeekMondayKey() })
              }
            >
              {isZh ? '上周周报' : 'Last Week'}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setReportModal({ open: true, kind: 'week', anchorDayKey: todayDayKey() })}
            >
              {isZh ? '本周周报' : 'This Week'}
            </Button>
          </div>
        </Row>

        <Row
          title={isZh ? '每周一自动提示查看上周周报' : 'Monday Weekly Report Prompt'}
          desc={
            isZh
              ? '每周一首次打开屏幕时间（完整或简洁模式）时自动弹窗提示回顾上周周报'
              : 'Automatically prompts on Mondays to review last week’s report when opening Screen Time'
          }
        >
          <Switch
            checked={sr?.notifications?.weeklyReportPrompt ?? true}
            onChange={(v) =>
              set((d) => {
                if (!d.screenRecord.notifications) {
                  d.screenRecord.notifications = { ...DEFAULT_SR_NOTIFICATIONS, appLimits: [] };
                }
                d.screenRecord.notifications.weeklyReportPrompt = v;
              })
            }
            label={isZh ? '每周一自动提示查看上周周报' : 'Monday Weekly Report Prompt'}
          />
        </Row>

        <Row
          title={isZh ? '初次使用引导' : 'Welcome Guide'}
          desc={
            isZh
              ? '重新查看屏幕时间与记忆的功能亮点，快速调整录制、画质与隐私开关'
              : 'Revisit Screen Time highlights and configure capture, quality, and privacy switches'
          }
        >
          <Button variant="secondary" size="sm" icon={Sparkles} onClick={() => onReplayOnboarding?.()}>
            {isZh ? '重新打开引导' : 'Replay Guide'}
          </Button>
        </Row>

        <Row
          title={isZh ? '开启屏幕时间统计' : 'Enable Screen Time'}
          desc={isZh ? '记录前台应用与窗口停留时长，不上传任何数据' : 'Track active apps and window duration locally'}
        >
          <Switch
            checked={sr?.enabled ?? true}
            onChange={(v) => set((d) => void (d.screenRecord.enabled = v))}
            label={isZh ? '开启屏幕时间统计' : 'Enable Screen Time'}
          />
        </Row>

        <Row
          title={isZh ? '自动截屏回溯' : 'Automatic Screenshots'}
          desc={isZh ? '按间隔保存屏幕变化画面，方便在时间轴与全局搜索里翻找历史内容' : 'Capture changed frames on an interval for visual timeline and search'}
        >
          <Switch
            checked={sr?.captureEnabled ?? false}
            onChange={(v) => set((d) => void (d.screenRecord.captureEnabled = v))}
            label={isZh ? '自动截屏回溯' : 'Automatic Screenshots'}
          />
        </Row>

        <Collapsible open={Boolean(sr?.captureEnabled)}>
          <Row
            title={isZh ? '截屏间隔' : 'Capture Interval'}
            desc={isZh ? '最短两次截屏的间隔，修改后立即生效' : 'Minimum interval between frames'}
          >
            <Select
              value={String(sr?.captureIntervalSecs ?? 5)}
              options={[
                { value: '1', label: isZh ? '1 秒' : '1s' },
                { value: '2', label: isZh ? '2 秒' : '2s' },
                { value: '3', label: isZh ? '3 秒' : '3s' },
                { value: '5', label: isZh ? '5 秒（推荐）' : '5s (Recommended)' },
                { value: '10', label: isZh ? '10 秒' : '10s' },
                { value: '15', label: isZh ? '15 秒' : '15s' },
                { value: '30', label: isZh ? '30 秒' : '30s' },
                { value: '60', label: isZh ? '1 分钟' : '1m' },
                { value: '120', label: isZh ? '2 分钟' : '2m' },
                { value: '300', label: isZh ? '5 分钟' : '5m' },
              ]}
              onChange={(v) => set((d) => void (d.screenRecord.captureIntervalSecs = Number(v)))}
            />
          </Row>

          <Row title={isZh ? '截屏画质与体积' : 'Image Quality'} desc={qualityDesc}>
            <Segmented<QualityTier>
              value={qualityTier}
              options={[
                { value: 'compact', label: isZh ? '省空间' : 'Compact' },
                { value: 'high', label: isZh ? '高清' : 'High' },
                { value: 'lossless', label: isZh ? '无损原图' : 'Lossless' },
              ]}
              onChange={(v) =>
                set((d) => {
                  d.screenRecord.imageQualityTier = v;
                  d.screenRecord.targetSizeEnabled = false;
                  d.screenRecord.imageFormat = 'webp';
                })
              }
            />
          </Row>

          <Row
            title={isZh ? '静止画面去重' : 'Static Deduplication'}
            desc={isZh ? '跳过内容几乎没变化的连续帧，减少重复截图' : 'Skip near-identical consecutive frames'}
          >
            <Segmented<DedupeLevel>
              value={dedupe}
              options={[
                { value: 'off', label: isZh ? '关闭' : 'Off' },
                { value: 'loose', label: isZh ? '宽松' : 'Loose' },
                { value: 'balanced', label: isZh ? '均衡' : 'Balanced' },
                { value: 'strict', label: isZh ? '严格' : 'Strict' },
              ]}
              onChange={(v) => set((d) => void (d.screenRecord.dedupeSensitivity = v))}
            />
          </Row>
        </Collapsible>

        <Row
          title={isZh ? '无操作记为离开' : 'Mark Away After Idle'}
          desc={isZh ? '超过此时长无键鼠操作时自动暂停新截屏并记为离开' : 'Pause new captures and mark away after this idle duration'}
        >
          <Select
            value={String(sr?.idleAwaySecs ?? 180)}
            options={[
              { value: '60', label: isZh ? '1 分钟' : '1 min' },
              { value: '180', label: isZh ? '3 分钟' : '3 min' },
              { value: '300', label: isZh ? '5 分钟' : '5 min' },
              { value: '600', label: isZh ? '10 分钟' : '10 min' },
              { value: '900', label: isZh ? '15 分钟' : '15 min' },
            ]}
            onChange={(v) => set((d) => void (d.screenRecord.idleAwaySecs = Number(v)))}
          />
        </Row>
      </Group>

      {/* 2. 空闲识别与隐私 */}
      <Group
        id="screenRecord-privacy"
        title={isZh ? '空闲识别与隐私' : 'Idle OCR & Privacy'}
        note={
          isZh
            ? '待识别截屏仅保留本机；手动补识支持随时暂停，退出或重启软件后未完成的补识会自动继续。'
            : 'Pending frames stay strictly on-device. Manual indexing can be paused anytime and resumes automatically after restart.'
        }
      >
        <Row
          title={isZh ? '本地文字识别进度' : 'Local OCR Indexing Progress'}
          desc={
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span>
                {ocrRunning
                  ? isZh
                    ? `${ocrAutoIdle ? '空闲自动补识中' : '正在后台补识'}：${ocrDone} / ${ocrTotal} 帧（${ocrPct}%）· 剩余 ${ocrPending} 帧`
                    : `${ocrAutoIdle ? 'Idle auto-indexing' : 'Indexing'}: ${ocrDone} / ${ocrTotal} (${ocrPct}%) · ${ocrPending} left`
                  : ocrPaused
                    ? isZh
                      ? `已暂停补识：已完成 ${ocrDone} / ${ocrTotal} 帧（${ocrPct}%）· 剩余 ${ocrPending} 帧（已释放引擎内存）`
                      : `Paused: ${ocrDone} / ${ocrTotal} (${ocrPct}%) · ${ocrPending} left`
                    : ocrPending > 0
                      ? isZh
                        ? `当前有 ${ocrPending} 帧历史截屏待本地识字与脱敏，支持随时暂停与断点续跑`
                        : `${ocrPending} historical captures waiting for local OCR & redaction`
                      : ocrFailed > 0
                        ? isZh
                          ? `全部待识帧已处理，另有 ${ocrFailed} 帧此前识别失败`
                          : `All pending frames indexed · ${ocrFailed} failed previously`
                        : isZh
                          ? '全部历史截屏已完成本地识字与脱敏'
                          : 'All captured screens are indexed locally'}
              </span>
              {(ocrRunning || ocrPaused) && ocrTotal > 0 && (
                <div
                  role="progressbar"
                  aria-valuenow={ocrPct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  style={{
                    width: '100%',
                    maxWidth: 320,
                    height: 5,
                    borderRadius: 999,
                    background: 'var(--fill, rgba(128, 128, 128, 0.16))',
                    overflow: 'hidden',
                  }}
                >
                  <div
                    style={{
                      width: `${Math.max(ocrPct, ocrRunning ? 2 : 0)}%`,
                      height: '100%',
                      borderRadius: 999,
                      background: ocrPaused ? 'var(--text-3, #8e8e93)' : 'var(--accent, #007aff)',
                      transition: 'width 220ms cubic-bezier(0.23, 1, 0.32, 1)',
                    }}
                  />
                </div>
              )}
            </div>
          }
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {ocrRunning ? (
              <Button size="sm" icon={Pause} disabled={ocrActionBusy} onClick={() => void pauseLocalOcr()}>
                {isZh ? '暂停' : 'Pause'}
              </Button>
            ) : ocrPending > 0 ? (
              <Button
                size="sm"
                variant={ocrPaused ? 'primary' : 'secondary'}
                icon={Play}
                disabled={ocrActionBusy}
                onClick={() => void startLocalOcr(false)}
              >
                {ocrPaused ? (isZh ? '继续补识' : 'Resume') : isZh ? '立即补识' : 'Index Now'}
              </Button>
            ) : ocrFailed > 0 ? (
              <Button size="sm" icon={RotateCcw} disabled={ocrActionBusy} onClick={() => void startLocalOcr(true)}>
                {isZh ? `重试失败 (${ocrFailed})` : `Retry (${ocrFailed})`}
              </Button>
            ) : null}
          </div>
        </Row>

        <Row
          title={isZh ? '空闲自动识字与脱敏' : 'Auto Local OCR When Idle'}
          desc={
            isZh
              ? '键鼠空闲达到设定时长后自动在后台补识文字与脱敏；鼠标一动或按键立即暂停并释放识别进程内存'
              : 'Run local OCR & redaction automatically when idle; pauses and frees RAM the instant input resumes'
          }
        >
          <Select
            value={String(sr?.idleOcrAfterSecs ?? 120)}
            options={[
              { value: '60', label: isZh ? '空闲 1 分钟后' : 'After 1 min idle' },
              { value: '120', label: isZh ? '空闲 2 分钟后（推荐）' : 'After 2 min idle' },
              { value: '180', label: isZh ? '空闲 3 分钟后' : 'After 3 min idle' },
              { value: '300', label: isZh ? '空闲 5 分钟后' : 'After 5 min idle' },
              { value: '0', label: isZh ? '关闭（仅手动识别）' : 'Off (Manual only)' },
            ]}
            onChange={(v) => set((d) => void (d.screenRecord.idleOcrAfterSecs = Number(v)))}
          />
        </Row>

        <Row
          title={isZh ? '跳过隐私窗口与密码软件' : 'Skip Private Windows & Password Managers'}
          desc={isZh ? '自动忽略浏览器无痕模式与常见密码管理器，不记录标题也不截屏' : 'Never record or capture incognito windows and password managers'}
        >
          <Switch
            checked={sr?.skipPrivateWindows ?? true}
            onChange={(v) => set((d) => void (d.screenRecord.skipPrivateWindows = v))}
            label={isZh ? '跳过隐私窗口与密码软件' : 'Skip Private Windows'}
          />
        </Row>

        <Row
          title={isZh ? '自动涂黑敏感信息' : 'Auto-Redact Sensitive Regions'}
          desc={
            isZh
              ? '本地识字检测到银行卡号、API 密钥、Token 与明文口令时自动涂黑原图并刷新缩略图（密码管理器会整窗跳过）'
              : 'Locally blacks out card numbers, API keys, tokens, and labeled plaintext secrets (password managers are skipped whole-window)'
          }
        >
          <Switch
            checked={sr?.autoRedactSensitive ?? true}
            onChange={(v) => set((d) => void (d.screenRecord.autoRedactSensitive = v))}
            label={isZh ? '自动涂黑敏感信息' : 'Auto-Redact Sensitive Regions'}
          />
        </Row>
      </Group>

      {/* 3. 专注与灵动岛 */}
      <Group id="screenRecord-focus" title={isZh ? '专注与灵动岛' : 'Focus & Dynamic Island'}>
        <Row title={isZh ? '每日专注目标' : 'Daily Focus Goal'}>
          <Select
            value={String(sr?.dailyFocusGoalMins ?? 240)}
            options={[
              { value: '120', label: '2h' },
              { value: '180', label: '3h' },
              { value: '240', label: '4h' },
              { value: '300', label: '5h' },
              { value: '360', label: '6h' },
            ]}
            onChange={(v) => set((d) => void (d.screenRecord.dailyFocusGoalMins = Number(v)))}
          />
        </Row>

        <Row
          title={isZh ? '健康提醒与全屏免打扰' : 'Health Reminders & Fullscreen DND'}
          desc={
            isZh
              ? '久坐、护眼 20-20-20、深夜提醒、应用每日额度与全屏自动推迟统一在灵动岛工作台实时预览和配置'
              : 'Configure sedentary, eye-care, late-night, app limits, and fullscreen DND with live preview in Island Studio'
          }
        >
          <Button
            size="sm"
            icon={Bell}
            onClick={() => {
              requestIslandNotificationsTab();
              void broadcast('navigate', 'island');
            }}
          >
            {isZh ? '前往配置与预览' : 'Open Studio'}
          </Button>
        </Row>

        <Row
          title={isZh ? '在灵动岛显示状态' : 'Show Status in Dynamic Island'}
          desc={isZh ? '同步显示当前专注时长与分心提醒' : 'Sync live focus state and gentle drift nudges to the Island'}
        >
          <Switch
            checked={sr?.islandSync ?? true}
            onChange={(v) => set((d) => void (d.screenRecord.islandSync = v))}
            label={isZh ? '在灵动岛显示状态' : 'Show Status in Dynamic Island'}
          />
        </Row>

        <Collapsible open={Boolean(sr?.islandSync ?? true)}>
          <Row
            title={isZh ? '每日分心预算上限' : 'Daily Distraction Budget'}
            desc={isZh ? '用于灵动岛显示今日剩余分心额度' : 'Shown as remaining distraction budget in Dynamic Island'}
          >
            <Select
              value={String(sr?.dailyDistractBudgetMins ?? 45)}
              options={[
                { value: '30', label: '30m' },
                { value: '45', label: '45m' },
                { value: '60', label: '1h' },
                { value: '90', label: '1.5h' },
              ]}
              onChange={(v) => set((d) => void (d.screenRecord.dailyDistractBudgetMins = Number(v)))}
            />
          </Row>

          <Row
            title={isZh ? '分心提醒阈值' : 'Distraction Nudge Threshold'}
            desc={isZh ? '连续停留在娱乐类应用超过设定时长后在灵动岛轻提醒一次' : 'Trigger a gentle nudge after continuous distraction'}
          >
            <Select
              value={String(sr?.driftNudgeMins ?? 10)}
              options={[
                { value: '0', label: isZh ? '关闭' : 'Off' },
                { value: '5', label: isZh ? '5 分钟' : '5m' },
                { value: '10', label: isZh ? '10 分钟' : '10m' },
                { value: '15', label: isZh ? '15 分钟' : '15m' },
                { value: '20', label: isZh ? '20 分钟' : '20m' },
              ]}
              onChange={(v) => set((d) => void (d.screenRecord.driftNudgeMins = Number(v)))}
            />
          </Row>
        </Collapsible>
      </Group>

      {/* 4. AI 与文字识别（复用主设置里的模型与密钥，不重复维护服务商列表） */}
      <Group
        id="screenRecord-ai"
        title={isZh ? 'AI 与文字识别' : 'AI & Text Recognition'}
        note={
          isZh
            ? '所有模型服务商与 API 密钥均复用主设置里的「AI 对话」和「文字识别」，无需重复填写。'
            : 'Providers and API keys are shared with main AI and OCR settings.'
        }
      >
        <Row
          title={isZh ? '服务商与密钥' : 'Providers & Keys'}
          desc={
            health
              ? isZh
                ? `对话：${slotStatusText(health.chat, true)} · 动态：${slotStatusText(health.moments, true)} · 识字：${slotStatusText(health.ocr, true)}`
                : `Chat: ${slotStatusText(health.chat, false)} · Moments: ${slotStatusText(health.moments, false)} · OCR: ${slotStatusText(health.ocr, false)}`
              : isZh
                ? '复用主设置已配置的模型服务商'
                : 'Uses providers configured in main settings'
          }
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <Button size="sm" onClick={() => onJumpSection('ai')}>
              {isZh ? '管理 AI 服务' : 'AI Providers'}
            </Button>
            <Button size="sm" onClick={() => onJumpSection('ocr')}>
              {isZh ? '文字识别设置' : 'OCR Settings'}
            </Button>
            <Button
              size="sm"
              icon={probing ? Loader2 : Radar}
              disabled={probing}
              onClick={() => void runProbe()}
            >
              {isZh ? (probing ? '检测中…' : '测试连通') : probing ? 'Testing…' : 'Test'}
            </Button>
          </div>
        </Row>

        <Row
          title={isZh ? '对话与补录模型' : 'Assistant Model'}
          desc={isZh ? '用于 AI 助手问答与自然语言补录空白时段' : 'Used for Memory Assistant and natural-language gap backfill'}
        >
          <Select
            value={sr?.chatModel ?? ''}
            options={modelOptions}
            onChange={(v) => set((d) => void (d.screenRecord.chatModel = v))}
          />
        </Row>

        <Row
          title={isZh ? '动态总结模型' : 'Moments Model'}
          desc={isZh ? '用于归纳时间段内容，建议选择支持看图的模型' : 'Used to summarize activity segments (vision-capable recommended)'}
        >
          <Select
            value={sr?.momentsModel ?? ''}
            options={modelOptions}
            onChange={(v) => set((d) => void (d.screenRecord.momentsModel = v))}
          />
        </Row>

        <Row
          title={isZh ? '动态分段时长' : 'Segment Duration'}
          desc={isZh ? '动态时间线默认按多长时间切为一段' : 'Default segment length in Dynamics timeline'}
        >
          <Segmented<SegmentLen>
            value={segDurationStr}
            options={[
              { value: '300', label: isZh ? '5 分钟' : '5m' },
              { value: '900', label: isZh ? '15 分钟' : '15m' },
              { value: '1800', label: isZh ? '30 分钟' : '30m' },
            ]}
            onChange={(v) => set((d) => void (d.screenRecord.segmentDurationSecs = Number(v)))}
          />
        </Row>

        <Row
          title={isZh ? '自动合并同主题相邻段' : 'Merge Adjacent Same-Topic Segments'}
          desc={isZh ? '动态总结完成后自动把连续做同一件事的相邻时段合为一条' : 'Merge consecutive segments on the same topic after summary'}
        >
          <Switch
            checked={sr?.mergeEnabled ?? true}
            onChange={(v) => set((d) => void (d.screenRecord.mergeEnabled = v))}
            label={isZh ? '自动合并同主题相邻段' : 'Merge Adjacent Segments'}
          />
        </Row>

        <Row
          title={isZh ? '屏幕文字识别引擎' : 'Screen OCR Engine'}
          desc={
            (sr?.ocrPrimaryEngine === 'siliconflow' || sr?.ocrPrimaryEngine === 'custom_vlm') && !sr?.allowCloudOcr
              ? isZh
                ? '需开启下方「允许云端文字识别升级」后生效；未开启时将自动回退本地引擎'
                : 'Enable "Allow Cloud OCR Upgrade" below to activate; falls back to local engines when off'
              : sr?.ocrPrimaryEngine === 'siliconflow'
                ? isZh
                  ? '共用主设置「文字识别」里的硅基流动 API 密钥'
                  : 'Shares SiliconFlow API key with main OCR settings'
                : sr?.ocrPrimaryEngine === 'custom_vlm'
                  ? isZh
                    ? '使用下方选定的支持看图的 AI 模型识别截屏文字'
                    : 'Uses the selected vision-capable model below for frame OCR'
                  : isZh
                    ? '默认优先本地引擎；不可用时自动按降级链回退'
                    : 'Defaults to local engines with automatic fallback'
          }
        >
          <Select
            value={sr?.ocrPrimaryEngine ?? 'auto'}
            options={[
              { value: 'auto', label: isZh ? '自动（本地优先）' : 'Auto (Local first)' },
              { value: 'paddle', label: isZh ? 'PaddleOCR（本地）' : 'PaddleOCR (Local)' },
              { value: 'rapid', label: isZh ? 'RapidOCR（本地）' : 'RapidOCR (Local)' },
              { value: 'system', label: isZh ? '系统自带 OCR' : 'System OCR' },
              { value: 'siliconflow', label: isZh ? '硅基流动（云端）' : 'SiliconFlow (Cloud)' },
              { value: 'custom_vlm', label: isZh ? '自定义视觉模型' : 'Custom Vision Model' },
            ]}
            onChange={(v) => set((d) => void (d.screenRecord.ocrPrimaryEngine = v))}
          />
        </Row>

        <Collapsible open={sr?.ocrPrimaryEngine === 'custom_vlm'}>
          <Row
            title={isZh ? '自定义 OCR 视觉模型' : 'Custom Vision OCR Model'}
            desc={isZh ? '复用主设置中已启用的 AI 服务商模型，建议选择支持看图的模型' : 'Select a vision-capable model from your enabled AI providers'}
          >
            <Select
              value={sr?.ocrCustomModel ?? ''}
              options={modelOptions}
              onChange={(v) => set((d) => void (d.screenRecord.ocrCustomModel = v))}
            />
          </Row>
        </Collapsible>

        <Row
          title={isZh ? '允许 AI 总结动态' : 'Allow AI Moments Summary'}
          desc={isZh ? '开启后才允许将已脱敏的时间段摘要与代表帧发送给所选模型' : 'Required before sending redacted segment data to AI'}
        >
          <Switch
            checked={sr?.allowAiMoments ?? false}
            onChange={(v) => set((d) => void (d.screenRecord.allowAiMoments = v))}
            label={isZh ? '允许 AI 总结动态' : 'Allow AI Moments Summary'}
          />
        </Row>

        <Row
          title={isZh ? '允许 AI 助手读取屏幕记忆' : 'Allow AI Assistant Access'}
          desc={isZh ? '开启后 AI 助手可检索已脱敏的活动记录回答你的提问' : 'Allow Assistant to use redacted screen memory context'}
        >
          <Switch
            checked={sr?.allowAiAssistant ?? false}
            onChange={(v) => set((d) => void (d.screenRecord.allowAiAssistant = v))}
            label={isZh ? '允许 AI 助手读取屏幕记忆' : 'Allow AI Assistant Access'}
          />
        </Row>

        <Row
          title={isZh ? '允许手记使用 AI 润色' : 'Allow AI Journal Polish'}
          desc={isZh ? '关闭时每日手记完全在本地生成，不联网' : 'Generates daily journals purely locally when off'}
        >
          <Switch
            checked={sr?.allowAiLife ?? false}
            onChange={(v) => set((d) => void (d.screenRecord.allowAiLife = v))}
            label={isZh ? '允许手记使用 AI 润色' : 'Allow AI Journal Polish'}
          />
        </Row>

        <Row
          title={isZh ? '允许云端文字识别升级' : 'Allow Cloud OCR Upgrade'}
          desc={isZh ? '开启后可将已本地脱敏的截帧交由云端模型复识，并在截图详情中手动重识' : 'Allow re-OCR of already-redacted frames with cloud models'}
        >
          <Switch
            checked={Boolean(sr?.allowCloudOcr) && (sr?.ocrUpgradeMode ?? 'local_only') !== 'local_only'}
            onChange={(v) =>
              set((d) => {
                d.screenRecord.allowCloudOcr = v;
                if (v) {
                  if (!d.screenRecord.ocrUpgradeMode || d.screenRecord.ocrUpgradeMode === 'local_only') {
                    d.screenRecord.ocrUpgradeMode = 'smart_low_conf';
                  }
                } else {
                  d.screenRecord.ocrUpgradeMode = 'local_only';
                }
              })
            }
            label={isZh ? '允许云端文字识别升级' : 'Allow Cloud OCR Upgrade'}
          />
        </Row>

        <Collapsible open={Boolean(sr?.allowCloudOcr) && (sr?.ocrUpgradeMode ?? 'local_only') !== 'local_only'}>
          <Row
            title={isZh ? '云端复识触发方式' : 'Cloud OCR Trigger Mode'}
            desc={isZh ? '仅处理已通过本地脱敏校验的截帧；按设定的间隔限速执行' : 'Only processes locally redacted frames under rate limits'}
          >
            <Select
              value={
                sr?.ocrUpgradeMode === 'manual' || sr?.ocrUpgradeMode === 'background_slow'
                  ? sr.ocrUpgradeMode
                  : 'smart_low_conf'
              }
              options={[
                { value: 'smart_low_conf', label: isZh ? '低可信度自动补强（推荐）' : 'Auto on low-confidence frames' },
                { value: 'background_slow', label: isZh ? '后台限速逐帧补强' : 'Slow background upgrade' },
                { value: 'manual', label: isZh ? '仅手动重新识别' : 'Manual re-OCR only' },
              ]}
              onChange={(v) => set((d) => void (d.screenRecord.ocrUpgradeMode = v))}
            />
          </Row>
        </Collapsible>
      </Group>

      {/* 5. 系统多轨采集 */}
      <Group
        id="screenRecord-telemetry"
        title={isZh ? '系统多轨采集' : 'System Telemetry Tracks'}
        note={
          isZh
            ? '在「时间轴 → 系统」中可缩放对照应用、性能与音频变化。关闭某项后该轨道不会记录伪 0 值。'
            : 'Inspect tracks under Timeline → System. Disabled tracks are recorded as missing rather than zero.'
        }
      >
        <Row
          title={isZh ? '开启系统多轨采集' : 'Enable System Tracks'}
          desc={isZh ? '记录处理器、显存、网络磁盘与供电等性能曲线' : 'Record CPU, GPU, network/disk, audio, and power tracks'}
        >
          <Switch
            checked={pulseCfg.enabled}
            onChange={(v) => void updatePulse({ enabled: v })}
            label={isZh ? '开启系统多轨采集' : 'Enable System Tracks'}
          />
        </Row>

        <Collapsible open={pulseCfg.enabled}>
          {PULSE_TRACK_ROWS.map((tr) => (
            <Row key={tr.key} title={isZh ? tr.zh : tr.en} desc={isZh ? tr.descZh : tr.descEn}>
              <Switch
                checked={Boolean(pulseCfg[tr.key])}
                onChange={(v) => void updatePulse({ [tr.key]: v })}
                label={isZh ? tr.zh : tr.en}
              />
            </Row>
          ))}
        </Collapsible>
      </Group>

      <ScreenTimeReportModal
        open={reportModal.open}
        initialKind={reportModal.kind}
        initialAnchorDayKey={reportModal.anchorDayKey}
        onClose={() => setReportModal((cur) => ({ ...cur, open: false }))}
      />
    </>
  );
}
