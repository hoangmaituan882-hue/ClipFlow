// 屏幕时间「设置 > AI 与识别」工作台（遵循 Apple macOS Grouped Inset Settings 规范）：
// - 顶部紧凑「服务状态」总览卡 + 真实端到端可用性探针（对话 / 动态看图 / OCR 降级链）
// - 分组 1「用途模型」：对话与自然语言补录、动态归纳（看图），移除无效占位槽
// - 分组 2「屏幕文字识别（OCR）」：首选引擎（硅基流动共享密钥 / 自定义视觉模型 / 本地引擎）+ 后台限速补全 + 折叠降级链与限流保护
// - 分组 3「动态归纳与合并」+ 分组 4「模型服务」（每服务商支持独立连通测试）

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  Bot,
  ChevronDown,
  ChevronRight,
  KeyRound,
  Loader2,
  Plus,
  Radar,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ai, ocr, screenRecord, system } from '@/lib/ipc';
import { useSettings, useSettingsStore } from '@/lib/settings';
import type { AiProvider, ProbeSlotStatus, ProviderProbeResult, Settings, SrAiHealthReport } from '@/lib/types';
import { Button, Collapsible, Segmented, Select, Switch } from '@/ui/controls';
import { DropdownMenu, notify, promptDialog } from '@/ui/overlays';
import { normalizeAiBaseUrl } from '@/views/main/aiUrl';

import { SILICONFLOW_OCR_PRESETS } from '../aiOcrModel';
import { computeRingMeter } from './settingsModel';
import { SettingsAmberRow, SettingsRingGauge } from './SettingsVisualSections';

const PROVIDER_PRESETS: { name: string; en?: string; kind: AiProvider['kind']; baseUrl: string }[] = [
  { name: '硅基流动', en: 'SiliconFlow', kind: 'openai', baseUrl: 'https://api.siliconflow.cn/v1' },
  { name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1' },
  { name: '通义千问', en: 'Qwen (Tongyi)', kind: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  { name: '智谱 GLM', en: 'Zhipu GLM', kind: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
  { name: 'Kimi', kind: 'openai', baseUrl: 'https://api.moonshot.cn/v1' },
  { name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1' },
  { name: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com' },
  { name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1' },
  { name: 'Ollama（本机）', en: 'Ollama (Local)', kind: 'openai', baseUrl: 'http://localhost:11434/v1' },
];

const FALLBACK_ENGINE_OPTIONS = [
  { id: 'paddle', zh: 'PaddleOCR（本地高精度）', en: 'PaddleOCR (Local)' },
  { id: 'rapid', zh: 'RapidOCR（本地轻量）', en: 'RapidOCR (Local Fast)' },
  { id: 'system', zh: '系统自带 OCR（原生兜底）', en: 'System OCR (Native)' },
] as const;

const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 10);

function statusDotClass(state: string): string {
  switch (state) {
    case 'ready':
      return 'is-ready';
    case 'degraded':
    case 'cooling':
      return 'is-warn';
    case 'error':
      return 'is-error';
    case 'offline':
      return 'is-offline';
    default:
      return 'is-idle';
  }
}

function statusShortLabel(slot: ProbeSlotStatus | undefined, isZh: boolean): string {
  if (!slot) return isZh ? '未检测' : 'Not tested';
  switch (slot.state) {
    case 'ready':
      return slot.latencyMs !== null ? `${isZh ? '可用' : 'Ready'} · ${slot.latencyMs}ms` : isZh ? '可用' : 'Ready';
    case 'degraded':
      return isZh ? '降级运行' : 'Degraded';
    case 'error':
      return isZh ? '不可用' : 'Unavailable';
    case 'offline':
      return isZh ? '离线' : 'Offline';
    case 'unconfigured':
      return isZh ? '未配置' : 'Unconfigured';
    default:
      return isZh ? '未检测' : 'Untested';
  }
}

export function ScreenTimeAiSettings() {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const qc = useQueryClient();
  const settings = useSettings();
  const updateSettings = useSettingsStore((s) => s.update);

  const keys = useQuery({ queryKey: ['ai-keys'], queryFn: ai.keys });
  const secretsQuery = useQuery({ queryKey: ['system-secrets'], queryFn: system.secrets });
  const ocrStatusQuery = useQuery({ queryKey: ['ocr-status'], queryFn: ocr.status });
  const healthQuery = useQuery({
    queryKey: ['sr-ai-health'],
    queryFn: () => screenRecord.aiHealthSnapshot(),
    refetchInterval: (q) => {
      const data = q.state.data;
      return data && (data.ocrQueue.pending > 0 || data.ocrQueue.running || data.circuitBreaker.tripped)
        ? 4000
        : false;
    },
  });

  const [liveReport, setLiveReport] = useState<SrAiHealthReport | null>(null);
  const [probingScope, setProbingScope] = useState<string | null>(null);
  const [enqueueingOcr, setEnqueueingOcr] = useState(false);
  const [providerProbes, setProviderProbes] = useState<Record<string, ProviderProbeResult>>({});
  const [probingProviderId, setProbingProviderId] = useState<string | null>(null);
  const [detected, setDetected] = useState<Record<string, string[]>>({});
  const [detecting, setDetecting] = useState<string | null>(null);
  const [ocrAdvancedOpen, setOcrAdvancedOpen] = useState(false);

  const report = useMemo(() => {
    if (!liveReport) return healthQuery.data ?? null;
    if (!healthQuery.data) return liveReport;
    return {
      ...liveReport,
      offline: healthQuery.data.offline,
      ocrQueue: healthQuery.data.ocrQueue,
      circuitBreaker: healthQuery.data.circuitBreaker,
    };
  }, [healthQuery.data, liveReport]);

  const handleEnqueueTodayOcr = async () => {
    if (enqueueingOcr) return;
    setEnqueueingOcr(true);
    try {
      const added = await screenRecord.enqueueDayOcrUpgrade();
      await qc.invalidateQueries({ queryKey: ['sr-ai-health'] });
      if (added > 0) {
        notify.success(
          isZh
            ? `已将今日 ${added} 帧低可信截图加入后台限速补全队列`
            : `Queued ${added} low-confidence frame(s) for background OCR upgrade`,
        );
      } else {
        notify.info(isZh ? '今日暂无待升级的低可信截帧' : 'No low-confidence frames pending upgrade today');
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setEnqueueingOcr(false);
    }
  };

  const mutate = (fn: (draft: Settings) => void) => {
    if (!settings) return;
    void updateSettings(fn)
      .then(() => qc.invalidateQueries({ queryKey: ['sr-ai-health'] }))
      .catch(notify.error);
  };

  const providers = useMemo(() => settings?.ai.providers ?? [], [settings?.ai.providers]);
  const sr = settings?.screenRecord;

  const allModels = useMemo(
    () =>
      providers
        .filter((p) => p.enabled)
        .flatMap((p) => p.models.map((m) => ({ value: `${p.id}/${m}`, label: `${p.name} · ${m}` }))),
    [providers],
  );

  const runProbe = async (scope: 'all' | 'chat' | 'moments' | 'ocr') => {
    setProbingScope(scope);
    try {
      const next = await screenRecord.probeAi(scope);
      setLiveReport(next);
      qc.setQueryData(['sr-ai-health'], next);
      if (scope === 'all') {
        const readyCount = [next.chat, next.moments, next.ocr].filter((s) => s.state === 'ready').length;
        notify.info(
          isZh
            ? `可用性检测完成：${readyCount}/3 项就绪`
            : `Health check complete: ${readyCount}/3 ready`,
        );
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setProbingScope(null);
    }
  };

  const runProviderProbe = async (p: AiProvider) => {
    setProbingProviderId(p.id);
    try {
      const res = await screenRecord.probeProvider(p.id);
      setProviderProbes((prev) => ({ ...prev, [p.id]: res }));
      if (res.ok) {
        notify.success(`${p.name}：${res.message}`);
      } else {
        notify.error(`${p.name}：${res.message}`);
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setProbingProviderId(null);
    }
  };

  const editSiliconflowSharedKey = async () => {
    const value = await promptDialog({
      title: isZh ? '设置硅基流动共享 API 密钥' : 'Set Shared SiliconFlow API Key',
      placeholder: 'sk-...',
    });
    if (value === null) return;
    try {
      await system.setSecret('siliconflow', value.trim() || null);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['system-secrets'] }),
        qc.invalidateQueries({ queryKey: ['ocr-status'] }),
        qc.invalidateQueries({ queryKey: ['sr-ai-health'] }),
      ]);
      notify.success(
        value.trim()
          ? isZh
            ? '硅基流动密钥已加密保存（与主设置「文字识别」共用）'
            : 'SiliconFlow key saved and shared with OCR settings'
          : isZh
            ? '已清除硅基流动共享密钥'
            : 'SiliconFlow key cleared',
      );
    } catch (err) {
      notify.error(err);
    }
  };

  const editProvider = (id: string, fn: (p: AiProvider) => void) =>
    mutate((d) => {
      const p = d.ai.providers.find((x) => x.id === id);
      if (p) fn(p);
    });

  const addProvider = (preset?: (typeof PROVIDER_PRESETS)[number]) =>
    mutate((d) => {
      d.ai.providers.push({
        id: newId(),
        name: preset ? (isZh ? preset.name : preset.en ?? preset.name) : isZh ? '自定义服务' : 'Custom Service',
        kind: preset?.kind ?? 'openai',
        baseUrl: preset?.baseUrl ?? '',
        models: [],
        enabled: true,
      });
    });

  const editKey = async (p: AiProvider) => {
    const value = await promptDialog({
      title: isZh ? `设置 ${p.name} API 密钥` : `Set API key for ${p.name}`,
      placeholder: 'sk-...',
    });
    if (value === null) return;
    try {
      const trimmed = value.trim();
      await ai.setKey(p.id, trimmed || null);
      void qc.invalidateQueries({ queryKey: ['ai-keys'] });
      void qc.invalidateQueries({ queryKey: ['ocr-status'] });
      void qc.invalidateQueries({ queryKey: ['sr-ai-health'] });
      notify.success(
        trimmed
          ? isZh
            ? '密钥已加密保存至本机'
            : 'API key encrypted locally'
          : isZh
            ? '密钥已清除'
            : 'API key cleared',
      );
    } catch (err) {
      notify.error(err);
    }
  };

  const detectModels = async (p: AiProvider) => {
    setDetecting(p.id);
    try {
      const list = await ai.models(p.id);
      setDetected((prev) => ({ ...prev, [p.id]: list }));
      if (list.length === 0) {
        notify.info(isZh ? '未拉取到模型列表，可点右侧「手动添加」填入模型名' : 'No models returned; add manually');
      } else {
        notify.success(isZh ? `已拉取 ${list.length} 个模型，点击下方标签启用` : `Found ${list.length} models`);
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setDetecting(null);
    }
  };

  const addModelManual = async (p: AiProvider) => {
    const value = await promptDialog({
      title: isZh ? `为 ${p.name} 手动添加模型` : `Add model to ${p.name}`,
      placeholder: 'Qwen/Qwen2.5-VL-72B-Instruct',
    });
    const name = value?.trim();
    if (name) {
      editProvider(p.id, (x) => {
        if (!x.models.includes(name)) x.models.push(name);
      });
    }
  };

  const addMenuItems = [
    ...PROVIDER_PRESETS.map((preset) => ({
      label: isZh ? preset.name : preset.en ?? preset.name,
      onSelect: () => addProvider(preset),
    })),
    { separator: true as const },
    {
      label: isZh ? '自定义 OpenAI 兼容服务' : 'Custom OpenAI-compatible',
      onSelect: () => addProvider(),
    },
  ];

  if (!settings || !sr) return null;

  const ocrPrimary = sr.ocrPrimaryEngine ?? 'auto';
  const ocrUpgradeMode = sr.ocrUpgradeMode ?? 'local_only';
  const allowCloudOcr = Boolean(sr.allowCloudOcr);
  const allowAiMoments = Boolean(sr.allowAiMoments);
  const allowAiAssistant = Boolean(sr.allowAiAssistant);
  const allowAiLife = Boolean(sr.allowAiLife);
  const offlineMode = Boolean(settings.general.offlineMode);
  const cloudOcrBgAllowed =
    allowCloudOcr && !offlineMode && (ocrUpgradeMode === 'background_slow' || ocrUpgradeMode === 'smart_low_conf');
  const ocrSfModel = sr.ocrSiliconflowModel ?? '';
  const effectiveSfModel = ocrSfModel.trim() || settings.ocr.siliconflowModel || 'deepseek-ai/DeepSeek-OCR';
  const ocrAutoFallback = sr.ocrAutoFallback ?? true;
  const fallbackChain =
    sr.ocrFallbackChain && sr.ocrFallbackChain.length > 0 ? sr.ocrFallbackChain : ['paddle', 'rapid', 'system'];
  const sfAvailable = Boolean(ocrStatusQuery.data?.siliconflow);
  const sfFromAi = Boolean(ocrStatusQuery.data?.siliconflowFromAi);
  const sfKeyMasked = secretsQuery.data?.siliconflow;
  const usesSiliconFlow = ocrPrimary === 'siliconflow' || (ocrPrimary === 'auto' && sfAvailable);
  const usesCloudOrVlm = ocrPrimary === 'siliconflow' || ocrPrimary === 'custom_vlm' || (ocrPrimary === 'auto' && sfAvailable);

  const toggleFallbackEngine = (engId: string) => {
    if (engId === 'system') return; // 系统 OCR 始终作为最终兜底
    const has = fallbackChain.includes(engId);
    const next = has
      ? fallbackChain.filter((x) => x !== engId)
      : [...fallbackChain.filter((x) => x !== 'system'), engId, 'system'];
    mutate((d) => {
      d.screenRecord.ocrFallbackChain = next;
    });
  };

  const todayQ = report?.todayQuality;
  const dailyCap = report?.ocrQueue.dailyCap ?? sr.ocrCloudDailyCap ?? 600;
  const upgradedToday = report?.ocrQueue.upgradedToday ?? 0;
  const queuePending = report?.ocrQueue.pending ?? 0;
  const quotaMeter =
    dailyCap > 0
      ? computeRingMeter(upgradedToday, dailyCap)
      : { pct: upgradedToday > 0 ? 100 : 0, tone: 'accent' as const };
  const pendingBarPct =
    dailyCap > 0 ? Math.min(100 - quotaMeter.pct, Math.round((queuePending / dailyCap) * 100)) : 0;

  const textFrames = todayQ?.textFrames ?? 0;
  const highConfFrames = todayQ?.highConfFrames ?? 0;
  const lowConfFrames = todayQ?.lowConfFrames ?? 0;
  const highConfPct = textFrames > 0 ? Math.round((highConfFrames / textFrames) * 100) : 0;

  const slotList = [report?.chat, report?.moments, report?.ocr];
  const readySlots = slotList.filter((s) => s?.state === 'ready').length;
  const configuredSlots = slotList.filter(
    (s) => s && s.state !== 'unconfigured' && s.state !== 'error' && s.state !== 'offline',
  ).length;
  const testedAny = slotList.some((s) => (s?.checkedAtMs ?? 0) > 0);
  const latencies = slotList
    .map((s) => s?.latencyMs)
    .filter((ms): ms is number => typeof ms === 'number' && ms > 0);
  const avgLatencyMs =
    latencies.length > 0
      ? Math.round(latencies.reduce((acc, n) => acc + n, 0) / latencies.length)
      : null;
  const healthRingPct = testedAny
    ? Math.round((readySlots / 3) * 100)
    : Math.round((configuredSlots / 3) * 100);
  const healthRingTone =
    slotList.some((s) => s?.state === 'error')
      ? ('danger' as const)
      : report?.circuitBreaker.tripped || slotList.some((s) => s?.state === 'degraded' || s?.state === 'unconfigured')
        ? ('warn' as const)
        : ('accent' as const);

  const needsSfKeyBanner = (ocrPrimary === 'siliconflow' || ocrPrimary === 'auto') && !sfAvailable;

  const dynamicHeadline = report?.offline
    ? isZh
      ? '离线模式已开启，云端对话与大模型 OCR 已自动回退至本地。'
      : 'Offline mode is on; cloud chat and OCR have fallen back to local engines.'
    : report?.circuitBreaker.tripped
      ? isZh
        ? `云端 OCR 限流冷却中（约 ${report.circuitBreaker.cooldownRemainingSecs} 秒后恢复），本地兜底接管中。`
        : `Cloud OCR is cooling down (${report.circuitBreaker.cooldownRemainingSecs}s left); local fallback active.`
      : dailyCap > 0
        ? isZh
          ? `今日云端 OCR 配额已用 ${quotaMeter.pct}%（${upgradedToday} / ${dailyCap} 帧）${queuePending > 0 ? ` · ${queuePending} 帧排队中` : ''}。`
          : `You've used ${quotaMeter.pct}% of today's cloud OCR quota (${upgradedToday}/${dailyCap}).`
        : isZh
          ? `今日已完成云端高精度识别 ${upgradedToday} 帧 · 密钥由本机 DPAPI 加密保存。`
          : `${upgradedToday} cloud OCR frames upgraded today · Keys stay encrypted locally.`;

  return (
    <div className="st-ais-page">
      <header className="sts-page-head">
        <div className="sts-page-head__text">
          <h1>{isZh ? 'AI 与识别' : 'AI & Recognition'}</h1>
          <p className="cn-numeric">{dynamicHeadline}</p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {usesCloudOrVlm && cloudOcrBgAllowed && (
            <Button
              variant="secondary"
              size="sm"
              loading={enqueueingOcr}
              disabled={enqueueingOcr}
              onClick={() => void handleEnqueueTodayOcr()}
            >
              <Sparkles size={13} />
              <span>{isZh ? '补扫低可信帧' : 'Upgrade Low-Conf'}</span>
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            loading={probingScope === 'all'}
            disabled={probingScope !== null}
            onClick={() => void runProbe('all')}
          >
            <Activity size={13} />
            <span>{isZh ? '检测可用性' : 'Check Availability'}</span>
          </Button>
        </div>
      </header>

      {/* 顶部可视化卡 1：今日云端 OCR 配额与通道状态条（仿图 4 Usage 顶部卡） */}
      <section className="st-ais-section">
        <div className="sts-card">
          <div className="sts-meter-card">
            <div className="sts-meter-head">
              <div>
                <strong>
                  {dailyCap > 0
                    ? quotaMeter.pct >= 85
                      ? isZh
                        ? '今日云端 OCR 额度接近上限'
                        : 'Daily cloud OCR budget nearly full'
                      : isZh
                        ? '后台限速 OCR 额度充足'
                        : 'Cloud OCR queue fits comfortably'
                    : isZh
                      ? '后台限速 OCR（未设每日上限）'
                      : 'Cloud OCR queue (no daily cap)'}
                </strong>
                <span className="cn-numeric">
                  {dailyCap > 0
                    ? isZh
                      ? `今日剩余约 ${Math.max(0, 100 - quotaMeter.pct)}%（${Math.max(0, dailyCap - upgradedToday)} 帧），明日 00:00 重置`
                      : `Leaves about ${Math.max(0, 100 - quotaMeter.pct)}% (${Math.max(0, dailyCap - upgradedToday)} frames) until 00:00`
                    : isZh
                      ? `最小请求间隔 ${sr.ocrCloudMinIntervalSecs ?? 10} 秒 · 单并发防 429 保护中`
                      : `Min gap ${sr.ocrCloudMinIntervalSecs ?? 10}s · single-concurrency rate guard active`}
                </span>
              </div>
              <div className="st-ais-health-slots" style={{ gap: 6 }}>
                {[
                  { key: 'chat', label: isZh ? '对话' : 'Chat', slot: report?.chat },
                  { key: 'moments', label: isZh ? '看图' : 'Vision', slot: report?.moments },
                  { key: 'ocr', label: 'OCR', slot: report?.ocr },
                ].map((item) => (
                  <div key={item.key} className="st-ais-health-pill" title={item.slot?.message}>
                    <span className={`st-ais-dot ${statusDotClass(item.slot?.state ?? 'idle')}`} aria-hidden="true" />
                    <span className="st-ais-health-pill__name">{item.label}</span>
                    <span className="st-ais-health-pill__val cn-numeric">{statusShortLabel(item.slot, isZh)}</span>
                  </div>
                ))}
              </div>
            </div>

            <div className="sts-seg-bar" aria-hidden="true">
              <div
                className={`sts-seg-bar__fill ${
                  quotaMeter.tone === 'danger' ? 'is-danger' : quotaMeter.tone === 'warn' ? 'is-warn' : 'is-accent'
                }`}
                style={{ width: `${Math.max(upgradedToday > 0 ? 3 : 0, quotaMeter.pct)}%` }}
              />
              {pendingBarPct > 0 && (
                <div className="sts-seg-bar__fill is-soft" style={{ width: `${Math.max(2, pendingBarPct)}%` }} />
              )}
            </div>

            <div className="sts-seg-legend cn-numeric">
              <span className="sts-seg-legend__item">
                <i
                  className="sts-seg-legend__dot"
                  style={{
                    background:
                      quotaMeter.tone === 'danger'
                        ? 'var(--sts-danger)'
                        : quotaMeter.tone === 'warn'
                          ? 'var(--sts-warn)'
                          : 'var(--sts-accent)',
                  }}
                />
                <b>{dailyCap > 0 ? `${quotaMeter.pct}%` : `${upgradedToday}`}</b>
                <em>{isZh ? `今日已升级 ${upgradedToday} 帧` : `${upgradedToday} upgraded today`}</em>
              </span>
              <span className="sts-seg-legend__item">
                <i
                  className="sts-seg-legend__dot"
                  style={{ background: 'color-mix(in oklab, var(--sts-accent) 42%, transparent)' }}
                />
                <b>{queuePending}</b>
                <em>{isZh ? '队列等待中' : 'Queued'}</em>
              </span>
              {lowConfFrames > 0 && (
                <span className="sts-seg-legend__item">
                  <i className="sts-seg-legend__dot" style={{ background: 'var(--sts-warn)' }} />
                  <b>{lowConfFrames}</b>
                  <em>{isZh ? '今日低可信待补扫' : 'Low-conf today'}</em>
                </span>
              )}
            </div>
          </div>

          {/* OCR 实时识别与降级流水线 */}
          {report?.ocrChain && report.ocrChain.length > 0 && (
            <div className="sts-flow-strip" aria-label={isZh ? 'OCR 识别与降级链路' : 'OCR Fallback Pipeline'}>
              <span className="sts-flow-node">{isZh ? '截帧本地脱敏' : 'Local Redact'}</span>
              {report.ocrChain.map((node, idx) => (
                <span key={node.engine} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span className="sts-flow-arrow" aria-hidden="true">
                    {idx === 0 ? '→' : '↘'}
                  </span>
                  <span
                    className={`sts-flow-node${idx === 0 ? ' is-primary' : ''}`}
                    title={node.detail}
                  >
                    <span className={`st-ais-dot ${statusDotClass(node.state)}`} aria-hidden="true" />
                    <span>{node.label}</span>
                    {node.latencyMs !== null && (
                      <em style={{ fontStyle: 'normal', opacity: 0.65 }} className="cn-numeric">
                        {node.latencyMs}ms
                      </em>
                    )}
                  </span>
                </span>
              ))}
            </div>
          )}

          {report?.circuitBreaker.tripped && (
            <SettingsAmberRow
              message={
                isZh
                  ? `云端 OCR 触发限流/异常保护（约 ${report.circuitBreaker.cooldownRemainingSecs} 秒后自动恢复），新截帧已平滑降级至本地引擎。`
                  : `Cloud OCR is cooling down (${report.circuitBreaker.cooldownRemainingSecs}s left); local fallback is active.`
              }
              action={
                <Button variant="secondary" size="sm" onClick={() => void runProbe('ocr')}>
                  {isZh ? '重新检测' : 'Re-check'}
                </Button>
              }
            />
          )}

          {needsSfKeyBanner && !report?.circuitBreaker.tripped && (
            <SettingsAmberRow
              message={
                isZh
                  ? '尚未填写硅基流动密钥；填入后与主设置「文字识别」自动共用，开启高精度云端 OCR。'
                  : 'SiliconFlow API key not set yet; shared automatically with main OCR settings.'
              }
              action={
                <Button variant="secondary" size="sm" onClick={() => void editSiliconflowSharedKey()}>
                  {isZh ? '填入共享密钥…' : 'Set Key…'}
                </Button>
              }
            />
          )}
        </div>

        {/* 顶部可视化卡 2：三枚环形仪表盘（仿图 4 下方三环） */}
        <div className="sts-card sts-rings-card">
          <SettingsRingGauge
            pct={dailyCap > 0 ? quotaMeter.pct : upgradedToday > 0 ? 100 : 0}
            valueText={dailyCap > 0 ? `${quotaMeter.pct}%` : String(upgradedToday)}
            centerSub={dailyCap > 0 ? (isZh ? '已用' : 'used') : isZh ? '帧' : 'frames'}
            title={isZh ? '云端 OCR 今日配额' : 'Daily Cloud OCR'}
            subtitle={
              dailyCap > 0
                ? isZh
                  ? `${upgradedToday} / ${dailyCap} · 明日 00:00 重置`
                  : `${upgradedToday}/${dailyCap} · Resets 00:00`
                : isZh
                  ? '未设每日上限'
                  : 'Unlimited daily'
            }
            tone={quotaMeter.tone}
          />
          <SettingsRingGauge
            pct={highConfPct}
            valueText={textFrames > 0 ? `${highConfPct}%` : '—'}
            centerSub={isZh ? '高可信' : 'high'}
            title={isZh ? '今日截帧可信度' : 'Today OCR Trust'}
            subtitle={
              textFrames > 0
                ? isZh
                  ? `${highConfFrames} / ${textFrames} 有字帧`
                  : `${highConfFrames}/${textFrames} text frames`
                : isZh
                  ? '今日暂无含文字截帧'
                  : 'No text frames today'
            }
            tone={textFrames > 0 && highConfPct < 50 ? 'warn' : 'accent'}
          />
          <SettingsRingGauge
            pct={healthRingPct}
            valueText={testedAny ? `${readySlots}/3` : `${configuredSlots}/3`}
            centerSub={testedAny ? (isZh ? '实测就绪' : 'ready') : isZh ? '已配置' : 'set'}
            title={isZh ? 'AI 服务通道' : 'AI Channels'}
            subtitle={
              avgLatencyMs !== null
                ? isZh
                  ? `平均响应 ${avgLatencyMs} ms`
                  : `Avg latency ${avgLatencyMs} ms`
                : isZh
                  ? '点右上角实测连通性'
                  : 'Run check to verify'
            }
            tone={healthRingTone}
          />
        </div>
      </section>

      {/* 区块 0：外发与 AI 显式授权（默认本地优先，逐用途显式开启，D2 / B1） */}
      <section className="st-ais-section">
        <div className="st-ais-sec-head">
          <h2>{isZh ? '外发与 AI 授权（默认仅本机）' : 'Cloud & AI Permissions (Local by Default)'}</h2>
          <span>
            {isZh
              ? '所有联网 OCR 与大模型分析均默认关闭，按用途逐项授权后才会外发允许采集应用的数据'
              : 'All cloud OCR and AI analysis are off by default; opt in per purpose to send capture-allowed data'}
          </span>
        </div>

        <div className="st-ais-card">
          <div className="st-ais-purpose-row">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '授权云端高精度 OCR' : 'Allow Cloud OCR'}</strong>
              <span>
                {isZh
                  ? '允许后台限速队列与详情页手动重识别将脱敏后的截帧发往云端 OCR / 视觉模型'
                  : 'Allows background upgrade queue and manual Re-OCR to send redacted frames to cloud OCR/VLM'}
              </span>
            </div>
            <Switch
              checked={allowCloudOcr}
              label={isZh ? '授权云端高精度 OCR' : 'Allow Cloud OCR'}
              onChange={(v) =>
                mutate((d) => {
                  d.screenRecord.allowCloudOcr = v;
                  // 每次重新开启云端 OCR 授权时统一复位为「仅手动重新识别」，防止旧配置中的后台模式静默触发自动上传（S3 / I7-2）
                  if (v) {
                    d.screenRecord.ocrUpgradeMode = 'manual';
                  }
                })
              }
            />
          </div>

          <div className="st-ais-purpose-row">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '授权动态 AI 归纳' : 'Allow AI Moments'}</strong>
              <span>
                {isZh
                  ? '允许将允许采集应用的代表截图与标题发往视觉模型，用于生成动态卡片与语义合并'
                  : 'Allows sending capture-allowed frames and titles to the vision model for Moments & merging'}
              </span>
            </div>
            <Switch
              checked={allowAiMoments}
              label={isZh ? '授权动态 AI 归纳' : 'Allow AI Moments'}
              onChange={(v) =>
                mutate((d) => {
                  d.screenRecord.allowAiMoments = v;
                })
              }
            />
          </div>

          <div className="st-ais-purpose-row">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '授权 AI 助手检索屏幕记忆' : 'Allow AI Assistant'}</strong>
              <span>
                {isZh
                  ? '允许在屏幕时间 AI 助手中将允许采集应用的活动摘要、OCR 命中与 Memory.md 发往对话模型'
                  : 'Allows AI Assistant to send capture-allowed activity summaries, OCR hits, and Memory.md to chat models'}
              </span>
            </div>
            <Switch
              checked={allowAiAssistant}
              label={isZh ? '授权 AI 助手检索屏幕记忆' : 'Allow AI Assistant'}
              onChange={(v) =>
                mutate((d) => {
                  d.screenRecord.allowAiAssistant = v;
                })
              }
            />
          </div>

          <div className="st-ais-purpose-row">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '授权 AI 撰写 Life 日常手记' : 'Allow AI Life Journal'}</strong>
              <span>
                {isZh
                  ? '关闭时仅由本地规则模板生成纯文本 Markdown 手记；开启后才允许调用模型润色'
                  : 'When off, Life journals are generated locally with a plain-text Markdown template only'}
              </span>
            </div>
            <Switch
              checked={allowAiLife}
              label={isZh ? '授权 AI 撰写 Life 日常手记' : 'Allow AI Life Journal'}
              onChange={(v) =>
                mutate((d) => {
                  d.screenRecord.allowAiLife = v;
                })
              }
            />
          </div>
        </div>
      </section>

      {/* 区块 1：用途模型（对话与自然语言补录 + 动态归纳看图） */}
      <section className="st-ais-section">
        <div className="st-ais-sec-head">
          <h2>{isZh ? '用途模型' : 'Purpose Models'}</h2>
          <span>{isZh ? '可按用途指定不同模型，点击测试实测延迟与看图能力' : 'Assign and verify models per task'}</span>
        </div>

        <div className="st-ais-card">
          {/* 对话与自然语言补录 */}
          <div className="st-ais-purpose-row is-with-probe">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '对话与补录解析' : 'Chat & Backfill Parsing'}</strong>
              <span>
                {isZh
                  ? '用于 AI 助手检索屏幕记忆、多轮问答与自然语言补充空白时段'
                  : 'Used by AI Assistant memory search and natural-language gap backfill'}
              </span>
              {report?.chat && report.chat.checkedAtMs > 0 && (
                <div className={`st-ais-probe-line ${statusDotClass(report.chat.state)}`}>
                  <i aria-hidden="true" />
                  <span>{report.chat.message}</span>
                </div>
              )}
            </div>
            <div className="st-ais-purpose-ctrl">
              {allModels.length === 0 ? (
                <span className="st-ais-dashed-slot">
                  <i aria-hidden="true" />
                  <span>{isZh ? '先在下方添加模型服务' : 'Add a service below'}</span>
                </span>
              ) : (
                <>
                  <Select
                    size="lg"
                    ariaLabel={isZh ? '对话模型' : 'Chat model'}
                    value={allModels.some((m) => m.value === sr.chatModel) ? sr.chatModel : ''}
                    onChange={(v) =>
                      mutate((d) => {
                        d.screenRecord.chatModel = v;
                      })
                    }
                    options={[
                      { value: '', label: isZh ? '跟随全局默认模型（推荐）' : 'Follow global default' },
                      ...allModels,
                    ]}
                  />
                  <button
                    type="button"
                    className="st-pill-btn"
                    disabled={probingScope !== null}
                    onClick={() => void runProbe('chat')}
                  >
                    {probingScope === 'chat' ? <Loader2 size={12} className="st-dy-spin" /> : <RefreshCw size={12} />}
                    <span>{isZh ? '测试' : 'Test'}</span>
                  </button>
                </>
              )}
            </div>
          </div>

          {/* 动态归纳（看图） */}
          <div className="st-ais-purpose-row is-with-probe">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '动态归纳（需支持看图）' : 'Moments Summarization (Vision)'}</strong>
              <span>
                {isZh
                  ? '看截图生成事件卡片与合并判断；推荐使用快思考或非推理视觉模型'
                  : 'Reads screenshots to write & merge moments; a fast vision model works best'}
              </span>
              {report?.moments && report.moments.checkedAtMs > 0 && (
                <div className={`st-ais-probe-line ${statusDotClass(report.moments.state)}`}>
                  <i aria-hidden="true" />
                  <span>{report.moments.message}</span>
                </div>
              )}
            </div>
            <div className="st-ais-purpose-ctrl">
              {allModels.length === 0 ? (
                <span className="st-ais-dashed-slot">
                  <i aria-hidden="true" />
                  <span>{isZh ? '先在下方添加模型服务' : 'Add a service below'}</span>
                </span>
              ) : (
                <>
                  <Select
                    size="lg"
                    ariaLabel={isZh ? '动态归纳模型' : 'Moments model'}
                    value={allModels.some((m) => m.value === sr.momentsModel) ? sr.momentsModel : ''}
                    onChange={(v) =>
                      mutate((d) => {
                        d.screenRecord.momentsModel = v;
                      })
                    }
                    options={[
                      { value: '', label: isZh ? '跟随全局视觉 / 默认模型' : 'Follow global vision / default' },
                      ...allModels,
                    ]}
                  />
                  <button
                    type="button"
                    className="st-pill-btn"
                    disabled={probingScope !== null}
                    onClick={() => void runProbe('moments')}
                  >
                    {probingScope === 'moments' ? <Loader2 size={12} className="st-dy-spin" /> : <RefreshCw size={12} />}
                    <span>{isZh ? '测试看图' : 'Test Vision'}</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* 区块 2：屏幕文字识别（OCR）与分级降级 */}
      <section className="st-ais-section">
        <div className="st-ais-sec-head">
          <h2>{isZh ? '屏幕文字识别（OCR）' : 'Screen OCR & Confidence'}</h2>
          <span>
            {isZh
              ? '硅基流动等大模型 OCR 可信度更高；抓帧先由本地脱敏快扫，后台再按限速补全'
              : 'Higher confidence with cloud/VLM OCR; local fast pass redacts before background upgrade'}
          </span>
        </div>

        <div className="st-ais-card">
          {/* 首选 OCR 引擎 */}
          <div className="st-ais-purpose-row is-with-probe">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '首选 OCR 引擎' : 'Primary OCR Engine'}</strong>
              <span>
                {isZh
                  ? '主引擎不可用、断网或限流时自动按降级链回退至本地引擎'
                  : 'Automatically falls back to local engines when offline or rate-limited'}
              </span>
              {report?.ocr && report.ocr.checkedAtMs > 0 && (
                <div className={`st-ais-probe-line ${statusDotClass(report.ocr.state)}`}>
                  <i aria-hidden="true" />
                  <span>{report.ocr.message}</span>
                </div>
              )}
            </div>
            <div className="st-ais-purpose-ctrl">
              <Select
                size="lg"
                ariaLabel={isZh ? '首选 OCR 引擎' : 'Primary OCR engine'}
                value={ocrPrimary}
                onChange={(v) =>
                  mutate((d) => {
                    d.screenRecord.ocrPrimaryEngine = v;
                  })
                }
                options={[
                  { value: 'auto', label: isZh ? '自动推荐（有密钥优先硅基流动）' : 'Auto (Prefer SiliconFlow)' },
                  { value: 'siliconflow', label: isZh ? '硅基流动大模型 OCR（高可信）' : 'SiliconFlow OCR (High Trust)' },
                  { value: 'custom_vlm', label: isZh ? '自定义视觉模型 OCR（复用已连服务）' : 'Custom Vision Model OCR' },
                  { value: 'paddle', label: isZh ? '本地 PaddleOCR（离线高精度）' : 'Local PaddleOCR' },
                  { value: 'rapid', label: isZh ? '本地 RapidOCR（离线轻量）' : 'Local RapidOCR' },
                  { value: 'system', label: isZh ? '系统自带 OCR（原生兜底）' : 'System Native OCR' },
                ]}
              />
              <button
                type="button"
                className="st-pill-btn"
                disabled={probingScope !== null}
                onClick={() => void runProbe('ocr')}
              >
                {probingScope === 'ocr' ? <Loader2 size={12} className="st-dy-spin" /> : <RefreshCw size={12} />}
                <span>{isZh ? '测试识别' : 'Test OCR'}</span>
              </button>
            </div>
          </div>

          {/* 硅基流动模型与共享密钥（渐进披露） */}
          <Collapsible open={usesSiliconFlow || ocrPrimary === 'auto'}>
            <div className="st-ais-purpose-row st-ais-purpose-row--sub">
              <div className="st-ais-purpose-info">
                <strong>{isZh ? '硅基流动 OCR 模型' : 'SiliconFlow OCR Model'}</strong>
                <span>
                  {sfAvailable
                    ? sfFromAi
                      ? isZh
                        ? '已自动复用下方「硅基流动」AI 服务商密钥（可单独覆盖共享 OCR 密钥）'
                        : 'Reusing SiliconFlow key from AI providers'
                      : isZh
                        ? `已启用共享 OCR 密钥（${sfKeyMasked ?? '已保存'}，与主设置「文字识别」共用）`
                        : `Shared OCR key configured (${sfKeyMasked ?? 'saved'})`
                    : isZh
                      ? '尚未填写硅基流动密钥；填写后与主设置「文字识别」自动共用'
                      : 'No SiliconFlow API key configured yet (shared with main OCR)'}
                </span>
              </div>
              <div className="st-ais-purpose-ctrl">
                <Select
                  size="sm"
                  style={{ minWidth: 210 }}
                  ariaLabel={isZh ? '硅基流动 OCR 模型' : 'SiliconFlow OCR model'}
                  value={ocrSfModel}
                  onChange={(v) => {
                    mutate((d) => {
                      d.screenRecord.ocrSiliconflowModel = v;
                    });
                  }}
                  options={[
                    {
                      value: '',
                      label: isZh
                        ? `跟随主设置（${effectiveSfModel.split('/').pop()}）`
                        : `Follow main (${effectiveSfModel.split('/').pop()})`,
                    },
                    ...SILICONFLOW_OCR_PRESETS.map((p) => ({
                      value: p.id,
                      label: isZh ? p.labelZh : p.labelEn,
                    })),
                    ...(ocrSfModel && !SILICONFLOW_OCR_PRESETS.some((p) => p.id === ocrSfModel)
                      ? [{ value: ocrSfModel, label: `${isZh ? '自定义' : 'Custom'} · ${ocrSfModel}` }]
                      : []),
                  ]}
                />
                <button
                  type="button"
                  className="st-pill-btn"
                  onClick={async () => {
                    const custom = await promptDialog({
                      title: isZh ? '自定义硅基流动 OCR 模型 ID' : 'Custom SiliconFlow OCR Model ID',
                      placeholder: 'deepseek-ai/DeepSeek-OCR',
                      initial: effectiveSfModel,
                    });
                    if (custom !== null) {
                      mutate((d) => {
                        d.screenRecord.ocrSiliconflowModel = custom.trim();
                      });
                    }
                  }}
                >
                  <span>{isZh ? '自定义 ID' : 'Custom ID'}</span>
                </button>
                <button type="button" className="st-pill-btn" onClick={() => void editSiliconflowSharedKey()}>
                  <KeyRound size={12} />
                  <span>{sfAvailable ? (isZh ? '共享密钥' : 'Key') : isZh ? '填入密钥' : 'Set Key'}</span>
                </button>
              </div>
            </div>
          </Collapsible>

          {/* 自定义视觉模型 OCR 选择 */}
          <Collapsible open={ocrPrimary === 'custom_vlm'}>
            <div className="st-ais-purpose-row st-ais-purpose-row--sub">
              <div className="st-ais-purpose-info">
                <strong>{isZh ? '自定义视觉 OCR 模型' : 'Custom Vision OCR Model'}</strong>
                <span>
                  {isZh
                    ? '从下方已连接服务挑选任意视觉模型（如本机 Ollama qwen2.5vl 或通义 VL）'
                    : 'Pick any vision model from connected services (e.g. local Ollama VL)'}
                </span>
              </div>
              <div className="st-ais-purpose-ctrl">
                {allModels.length === 0 ? (
                  <span className="st-ais-dashed-slot">
                    <i aria-hidden="true" />
                    <span>{isZh ? '先在下方添加视觉模型' : 'Add a vision model below'}</span>
                  </span>
                ) : (
                  <Select
                    size="lg"
                    ariaLabel={isZh ? '自定义视觉 OCR 模型' : 'Custom vision OCR model'}
                    value={allModels.some((m) => m.value === sr.ocrCustomModel) ? (sr.ocrCustomModel ?? '') : ''}
                    onChange={(v) =>
                      mutate((d) => {
                        d.screenRecord.ocrCustomModel = v;
                      })
                    }
                    options={[
                      { value: '', label: isZh ? '请选择一个视觉模型…' : 'Select a vision model…' },
                      ...allModels,
                    ]}
                  />
                )}
              </div>
            </div>
          </Collapsible>

          {/* 后台限速大模型补全方式 */}
          <Collapsible open={usesCloudOrVlm}>
            <div className="st-ais-purpose-row st-ais-purpose-row--sub">
              <div className="st-ais-purpose-info">
                <strong>{isZh ? '大模型 OCR 补充方式' : 'Cloud OCR Schedule'}</strong>
                <span>
                  {isZh
                    ? '抓帧先由本地快速引擎完成脱敏与初扫，后续按限速队列异步用大模型补充高精度文字'
                    : 'Fast local pass redacts first; background rate-limited queue upgrades frames asynchronously'}
                </span>
                {report?.ocrQueue && (report.ocrQueue.pending > 0 || report.ocrQueue.upgradedToday > 0) && (
                  <div className="st-ais-queue-meta cn-numeric">
                    {isZh
                      ? `今日已补充 ${report.ocrQueue.upgradedToday}${report.ocrQueue.dailyCap > 0 ? ` / ${report.ocrQueue.dailyCap}` : ''} 帧 · 队列等待 ${report.ocrQueue.pending} 帧`
                      : `Upgraded today: ${report.ocrQueue.upgradedToday}${report.ocrQueue.dailyCap > 0 ? ` / ${report.ocrQueue.dailyCap}` : ''} · Queue: ${report.ocrQueue.pending}`}
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Select
                  size="lg"
                  ariaLabel={isZh ? '大模型 OCR 补充方式' : 'Cloud OCR schedule'}
                  value={ocrUpgradeMode}
                  onChange={(v) =>
                    mutate((d) => {
                      d.screenRecord.ocrUpgradeMode = v;
                    })
                  }
                  options={[
                    {
                      value: 'background_slow',
                      label: isZh ? '本地快扫 + 后台限速补全（推荐）' : 'Local fast + background slow upgrade',
                    },
                    {
                      value: 'smart_low_conf',
                      label: isZh ? '仅低可信度与关键帧补全（省额度）' : 'Low-confidence & key frames only',
                    },
                    {
                      value: 'manual',
                      label: isZh ? '仅在详情页手动重新识别' : 'Manual re-OCR only',
                    },
                    {
                      value: 'local_only',
                      label: isZh ? '仅本地离线识别（不联网）' : 'Local offline only',
                    },
                  ]}
                />
                {cloudOcrBgAllowed && (
                  <button
                    type="button"
                    className="st-pill-btn"
                    disabled={enqueueingOcr}
                    title={isZh ? '将今天早些时候系统 OCR 识别的低可信截帧慢慢加入后台大模型队列补全' : 'Queue today’s low-confidence frames for slow cloud OCR'}
                    onClick={() => void handleEnqueueTodayOcr()}
                  >
                    {enqueueingOcr ? <Loader2 size={12} className="st-dy-spin" /> : <Sparkles size={12} />}
                    <span>{isZh ? '补充今日低可信帧' : 'Upgrade Today'}</span>
                  </button>
                )}
                {!allowCloudOcr && ocrUpgradeMode !== 'local_only' && (
                  <span style={{ fontSize: 11.5, color: 'var(--sts-warn)' }}>
                    {isZh ? '需先在上方开启「授权云端高精度 OCR」才会联网' : 'Enable "Allow Cloud OCR" above to upload'}
                  </span>
                )}
              </div>
            </div>
          </Collapsible>

          {/* 渐进披露：降级链与限流保护 */}
          <div className="st-ais-disclosure-head">
            <button
              type="button"
              className="st-ais-disclosure-btn"
              aria-expanded={ocrAdvancedOpen}
              onClick={() => setOcrAdvancedOpen((v) => !v)}
            >
              {ocrAdvancedOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span>{isZh ? '降级链、可信度阈值与限流保护' : 'Fallback Chain, Threshold & Rate Limits'}</span>
              <span className="st-ais-disclosure-hint cn-numeric">
                {ocrAutoFallback
                  ? isZh
                    ? `自动降级已开 · 间隔 ${sr.ocrCloudMinIntervalSecs ?? 10}s`
                    : `Auto fallback · ${sr.ocrCloudMinIntervalSecs ?? 10}s gap`
                  : isZh
                    ? '自动降级已关'
                    : 'Fallback off'}
              </span>
            </button>
          </div>

          <Collapsible open={ocrAdvancedOpen}>
            <div className="st-ais-purpose-row st-ais-purpose-row--sub">
              <div className="st-ais-purpose-info">
                <strong>{isZh ? '失败时自动降级' : 'Automatic Fallback'}</strong>
                <span>{isZh ? '主引擎断网、超时或 429 限流时自动回退至下一级本地引擎，并标注降级状态' : 'Fall back cleanly on timeout, offline, or HTTP 429'}</span>
              </div>
              <Switch
                checked={ocrAutoFallback}
                label={isZh ? '失败时自动降级' : 'Automatic Fallback'}
                onChange={(v) =>
                  mutate((d) => {
                    d.screenRecord.ocrAutoFallback = v;
                  })
                }
              />
            </div>

            <div className="st-ais-purpose-row st-ais-purpose-row--sub is-stack">
              <div className="st-ais-purpose-info">
                <strong>{isZh ? '后备引擎顺序' : 'Fallback Engines'}</strong>
                <span>{isZh ? '勾选参与本地快速初扫与降级兜底的离线引擎' : 'Local engines used for initial pass and fallback'}</span>
              </div>
              <div className="st-ais-chain-list">
                {FALLBACK_ENGINE_OPTIONS.map((opt) => {
                  const active = opt.id === 'system' || fallbackChain.includes(opt.id);
                  const node = report?.ocrChain.find((n) => n.engine === opt.id);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`st-ais-chain-chip${active ? ' is-on' : ''}`}
                      disabled={opt.id === 'system'}
                      title={node?.detail}
                      onClick={() => toggleFallbackEngine(opt.id)}
                    >
                      <span
                        className={`st-ais-dot ${statusDotClass(node?.state ?? (active ? 'ready' : 'idle'))}`}
                        aria-hidden="true"
                      />
                      <span>{isZh ? opt.zh : opt.en}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="st-ais-purpose-row st-ais-purpose-row--sub">
              <div className="st-ais-purpose-info">
                <strong>{isZh ? '互联网限速与每日上限' : 'Rate Limit & Daily Cap'}</strong>
                <span>{isZh ? '单并发后台队列的最小请求间隔与每日云端补全上限，防止高频抓帧触发 429' : 'Minimum delay and daily budget for cloud OCR queue'}</span>
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <Select
                  size="sm"
                  style={{ minWidth: 112 }}
                  ariaLabel={isZh ? '云端最小间隔' : 'Min interval'}
                  value={String(sr.ocrCloudMinIntervalSecs ?? 10)}
                  onChange={(v) =>
                    mutate((d) => {
                      d.screenRecord.ocrCloudMinIntervalSecs = Number(v);
                    })
                  }
                  options={[
                    { value: '5', label: isZh ? '间隔 ≥ 5 秒' : '≥ 5s gap' },
                    { value: '10', label: isZh ? '间隔 ≥ 10 秒' : '≥ 10s gap' },
                    { value: '20', label: isZh ? '间隔 ≥ 20 秒' : '≥ 20s gap' },
                    { value: '30', label: isZh ? '间隔 ≥ 30 秒' : '≥ 30s gap' },
                    { value: '60', label: isZh ? '间隔 ≥ 60 秒' : '≥ 60s gap' },
                  ]}
                />
                <Select
                  size="sm"
                  style={{ minWidth: 118 }}
                  ariaLabel={isZh ? '每日上限' : 'Daily cap'}
                  value={String(sr.ocrCloudDailyCap ?? 600)}
                  onChange={(v) =>
                    mutate((d) => {
                      d.screenRecord.ocrCloudDailyCap = Number(v);
                    })
                  }
                  options={[
                    { value: '200', label: isZh ? '每日 ≤ 200 帧' : '≤ 200 / day' },
                    { value: '600', label: isZh ? '每日 ≤ 600 帧' : '≤ 600 / day' },
                    { value: '1200', label: isZh ? '每日 ≤ 1200 帧' : '≤ 1200 / day' },
                    { value: '0', label: isZh ? '每日不限' : 'Unlimited' },
                  ]}
                />
                <Select
                  size="sm"
                  style={{ minWidth: 128 }}
                  ariaLabel={isZh ? '低可信优先阈值' : 'Priority threshold'}
                  value={String(Math.round((sr.ocrConfidenceThreshold ?? 0.78) * 100))}
                  onChange={(v) =>
                    mutate((d) => {
                      d.screenRecord.ocrConfidenceThreshold = Number(v) / 100;
                    })
                  }
                  options={[
                    { value: '65', label: isZh ? '低可信 < 65%' : 'Low < 65%' },
                    { value: '78', label: isZh ? '低可信 < 78%' : 'Low < 78%' },
                    { value: '85', label: isZh ? '低可信 < 85%' : 'Low < 85%' },
                  ]}
                />
              </div>
            </div>

            <div className="st-ais-privacy-foot">
              <ShieldCheck size={13} />
              <span>
                {isZh
                  ? '隐私保护：开启敏感信息自动涂黑时，截图会先由本地引擎涂黑银行卡、密码与密钥区域后再发送至云端 OCR；忽略应用与离线模式下绝不上传。'
                  : 'Privacy: Sensitive credentials are redacted locally before any cloud OCR request. Ignored apps and offline mode never upload.'}
              </span>
            </div>
          </Collapsible>
        </div>
      </section>

      {/* 区块 3：动态分段与语义合并参数 */}
      <section className="st-ais-section">
        <div className="st-ais-sec-head">
          <h2>{isZh ? '动态归纳与合并' : 'Moments & Semantic Merge'}</h2>
          <span>{isZh ? '控制时间窗切片粒度与连续事件的自动合并策略' : 'Control segmentation windows and auto-merging'}</span>
        </div>

        <div className="st-ais-card">
          <div className="st-ais-purpose-row">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '分段窗口大小' : 'Segment Duration'}</strong>
              <span>{isZh ? '每多少分钟切分为一段待归纳动态（默认 5 分钟）' : 'Duration of each activity segment'}</span>
            </div>
            <Segmented
              value={String(sr.segmentDurationSecs ?? 300)}
              onChange={(v) =>
                mutate((d) => {
                  d.screenRecord.segmentDurationSecs = Number(v);
                })
              }
              options={[300, 900, 1800].map((sec) => ({
                value: String(sec),
                label: `${sec / 60} ${isZh ? '分钟' : 'min'}`,
              }))}
            />
          </div>

          <div className="st-ais-purpose-row">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '代表帧采样间隔' : 'Sample Interval'}</strong>
              <span>{isZh ? '每段内按多密抽样代表截图给动态页与视觉模型' : 'Sampling interval within each segment'}</span>
            </div>
            <Segmented
              value={String(sr.segmentSampleIntervalSecs ?? 20)}
              onChange={(v) =>
                mutate((d) => {
                  d.screenRecord.segmentSampleIntervalSecs = Number(v);
                })
              }
              options={[10, 20, 30, 60].map((sec) => ({
                value: String(sec),
                label: `${sec}s`,
              }))}
            />
          </div>

          <div className="st-ais-purpose-row">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '后台自动归纳' : 'Auto-summarize in background'}</strong>
              <span>{isZh ? '每 5 分钟自动归纳新产生的待归纳动态段' : 'Automatically summarize new pending segments every 5 min'}</span>
            </div>
            <Switch
              checked={sr.autoSummarize ?? false}
              label={isZh ? '后台自动归纳' : 'Auto-summarize in background'}
              onChange={(v) =>
                mutate((d) => {
                  d.screenRecord.autoSummarize = v;
                })
              }
            />
          </div>

          <div className="st-ais-purpose-row">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '自动合并连续同一事件' : 'Auto-merge continuous events'}</strong>
              <span>{isZh ? '判断相邻两段属于同一件事时自动合并并保留原始段回溯' : 'Merge adjacent segments of the same task while preserving originals'}</span>
            </div>
            <Switch
              checked={sr.mergeEnabled ?? true}
              label={isZh ? '自动合并连续同一事件' : 'Auto-merge continuous events'}
              onChange={(v) =>
                mutate((d) => {
                  d.screenRecord.mergeEnabled = v;
                })
              }
            />
          </div>

          <Collapsible open={sr.mergeEnabled ?? true}>
            <div className="st-ais-purpose-row st-ais-purpose-row--sub">
              <div className="st-ais-purpose-info">
                <strong>{isZh ? '合并最大跨度 / 间隔' : 'Merge max span / gap'}</strong>
                <span>{isZh ? '避免跨越过长的无关活动被合在一起' : 'Upper limits for automatic backward merging'}</span>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <Select
                  size="sm"
                  style={{ minWidth: 112 }}
                  ariaLabel={isZh ? '合并最大跨度' : 'Merge max span'}
                  value={String(sr.mergeMaxSpanSecs ?? 7200)}
                  onChange={(v) =>
                    mutate((d) => {
                      d.screenRecord.mergeMaxSpanSecs = Number(v);
                    })
                  }
                  options={[
                    { value: '3600', label: isZh ? '跨度 ≤ 1 小时' : 'Span ≤ 1h' },
                    { value: '7200', label: isZh ? '跨度 ≤ 2 小时' : 'Span ≤ 2h' },
                    { value: '14400', label: isZh ? '跨度 ≤ 4 小时' : 'Span ≤ 4h' },
                  ]}
                />
                <Select
                  size="sm"
                  style={{ minWidth: 112 }}
                  ariaLabel={isZh ? '合并最大间隔' : 'Merge max gap'}
                  value={String(sr.mergeMaxGapSecs ?? 600)}
                  onChange={(v) =>
                    mutate((d) => {
                      d.screenRecord.mergeMaxGapSecs = Number(v);
                    })
                  }
                  options={[
                    { value: '300', label: isZh ? '间隔 ≤ 5 分钟' : 'Gap ≤ 5m' },
                    { value: '600', label: isZh ? '间隔 ≤ 10 分钟' : 'Gap ≤ 10m' },
                    { value: '1200', label: isZh ? '间隔 ≤ 20 分钟' : 'Gap ≤ 20m' },
                  ]}
                />
              </div>
            </div>
          </Collapsible>

          <div className="st-ais-purpose-row is-stack">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '动态归纳附加提示词（可选）' : 'Custom summarization instructions (optional)'}</strong>
              <span>{isZh ? '例如指定项目术语、输出侧重点或需要特别关注的事件' : 'Extra hints appended to the summarization system prompt'}</span>
            </div>
            <textarea
              className="st-ais-textarea"
              rows={2}
              defaultValue={sr.momentsPromptAddon ?? ''}
              placeholder={isZh ? '例如：看到 DATO-OCR 仓库时统一归类为「ClipFlow 开发」…' : 'e.g. Group work on repo X under Project Alpha…'}
              onBlur={(e) =>
                mutate((d) => {
                  d.screenRecord.momentsPromptAddon = e.target.value;
                })
              }
            />
          </div>
        </div>
      </section>

      {/* 区块 4：模型服务 */}
      <section className="st-ais-section">
        <div className="st-ais-sec-head">
          <h2>{isZh ? '模型服务' : 'Model Services'}</h2>
          {providers.length > 0 && (
            <DropdownMenu align="end" items={addMenuItems}>
              <button type="button" className="st-dy-primary-btn">
                <Plus size={13} />
                <span>{isZh ? '新增服务' : 'Add Service'}</span>
                <ChevronDown size={12} />
              </button>
            </DropdownMenu>
          )}
        </div>

        {providers.length === 0 ? (
          <div className="st-ais-empty-card">
            <div className="st-ais-empty-icon">
              <Bot size={22} />
            </div>
            <h3>{isZh ? '连接第一个模型服务' : 'Connect your first model service'}</h3>
            <p>
              {isZh
                ? '选一个服务商、填好密钥，即可拉取模型列表；同时供动态归纳、AI 助手与视觉 OCR 共用。'
                : 'Pick a provider and enter your API key to share across Moments, AI Assistant, and Vision OCR.'}
            </p>
            <DropdownMenu align="center" items={addMenuItems}>
              <button type="button" className="st-dy-primary-btn">
                <Plus size={14} />
                <span>{isZh ? '新增服务' : 'Add Service'}</span>
              </button>
            </DropdownMenu>
          </div>
        ) : (
          <div className="st-ais-providers">
            {providers.map((p) => {
              const found = detected[p.id];
              const maskedKey = keys.data?.[p.id];
              const probe = providerProbes[p.id];
              return (
                <article key={p.id} className="st-ais-provider-card">
                  <div className="st-ais-provider-head">
                    <input
                      type="text"
                      className="st-ais-name-input"
                      defaultValue={p.name}
                      onBlur={(e) => {
                        const v = e.target.value.trim();
                        if (v) editProvider(p.id, (x) => void (x.name = v));
                      }}
                    />
                    <Segmented
                      value={p.kind === 'anthropic' ? 'anthropic' : 'openai'}
                      onChange={(v) => editProvider(p.id, (x) => void (x.kind = v as 'openai' | 'anthropic'))}
                      options={[
                        { value: 'openai', label: 'OpenAI' },
                        { value: 'anthropic', label: 'Anthropic' },
                      ]}
                    />
                    <Switch
                      checked={p.enabled}
                      label={isZh ? '启用此服务' : 'Enable service'}
                      onChange={(v) => editProvider(p.id, (x) => void (x.enabled = v))}
                    />
                    <button
                      type="button"
                      className="st-icon-btn"
                      style={{ width: 28, height: 28 }}
                      title={isZh ? '删除服务商' : 'Remove provider'}
                      onClick={() =>
                        mutate((d) => {
                          d.ai.providers = d.ai.providers.filter((x) => x.id !== p.id);
                        })
                      }
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>

                  <div className="st-ais-provider-grid">
                    <label className="st-ais-field">
                      <span>{isZh ? '接口地址 (Base URL)' : 'Base URL'}</span>
                      <input
                        type="text"
                        className="st-ais-input"
                        defaultValue={p.baseUrl}
                        placeholder={p.kind === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'}
                        onBlur={(e) => {
                          const norm = normalizeAiBaseUrl(
                            e.target.value,
                            p.kind === 'anthropic' ? 'anthropic' : 'openai',
                          );
                          e.target.value = norm;
                          editProvider(p.id, (x) => void (x.baseUrl = norm));
                        }}
                      />
                    </label>

                    <div className="st-ais-field">
                      <span>{isZh ? 'API 密钥（本机 DPAPI 加密）' : 'API Key (Encrypted locally)'}</span>
                      <div className="st-ais-key-row">
                        <span className="cn-mono st-ais-key-val">
                          {maskedKey ?? (isZh ? '尚未设置（Ollama 本机可留空）' : 'Not set')}
                        </span>
                        <button type="button" className="st-pill-btn" onClick={() => void editKey(p)}>
                          <KeyRound size={12} />
                          <span>{maskedKey ? (isZh ? '修改密钥' : 'Change') : isZh ? '填入密钥' : 'Set key'}</span>
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* 模型列表、拉取与单服务商连通测试 */}
                  <div className="st-ais-models-bar">
                    <span className="st-ais-models-label">
                      <Sparkles size={12} />
                      <span>
                        {isZh ? `已启用模型 (${p.models.length})` : `Enabled Models (${p.models.length})`}
                      </span>
                      {probe && (
                        <span className={`st-ais-probe-badge ${probe.ok ? 'is-ready' : 'is-error'}`}>
                          {probe.ok ? `${probe.latencyMs}ms` : isZh ? '失败' : 'Failed'}
                        </span>
                      )}
                    </span>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="st-pill-btn"
                        disabled={!p.baseUrl || probingProviderId === p.id}
                        onClick={() => void runProviderProbe(p)}
                      >
                        {probingProviderId === p.id ? (
                          <Loader2 size={12} className="st-dy-spin" />
                        ) : (
                          <Activity size={12} />
                        )}
                        <span>{isZh ? '测试连通' : 'Test'}</span>
                      </button>
                      <button
                        type="button"
                        className="st-pill-btn"
                        disabled={!p.baseUrl || detecting === p.id}
                        onClick={() => void detectModels(p)}
                      >
                        <Radar size={12} />
                        <span>{detecting === p.id ? (isZh ? '拉取中…' : 'Fetching…') : isZh ? '拉取模型' : 'Fetch models'}</span>
                      </button>
                      <button type="button" className="st-pill-btn" onClick={() => void addModelManual(p)}>
                        <Plus size={12} />
                        <span>{isZh ? '手动添加' : 'Add'}</span>
                      </button>
                    </div>
                  </div>

                  {probe && !probe.ok && (
                    <div className="st-ais-probe-line is-error" style={{ marginTop: 2 }}>
                      <i aria-hidden="true" />
                      <span>{probe.message}</span>
                    </div>
                  )}

                  {(p.models.length > 0 || (found && found.length > 0)) && (
                    <div className="st-ais-model-chips">
                      {p.models.map((m) => (
                        <span key={m} className="st-ais-chip is-added">
                          <span>{m}</span>
                          <button
                            type="button"
                            aria-label={isZh ? '移除模型' : 'Remove model'}
                            onClick={() =>
                              editProvider(p.id, (x) => {
                                x.models = x.models.filter((y) => y !== m);
                              })
                            }
                          >
                            <X size={11} />
                          </button>
                        </span>
                      ))}
                      {found
                        ?.filter((m) => !p.models.includes(m))
                        .slice(0, 48)
                        .map((m) => (
                          <button
                            key={m}
                            type="button"
                            className="st-ais-chip"
                            title={isZh ? '点击启用此模型' : 'Click to enable model'}
                            onClick={() => editProvider(p.id, (x) => void x.models.push(m))}
                          >
                            <Plus size={11} />
                            <span>{m}</span>
                          </button>
                        ))}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
