// 设置页：文字识别引擎、硅基流动视觉模型探测、PaddleOCR 与本地公式模型管理（按需懒加载）。

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Gauge, ListChecks } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { ocr } from '@/lib/ipc/ocrTranslateAi';
import { system } from '@/lib/ipc/system';
import { isMac } from '@/lib/platform';
import type { AppInfo, EngineStatus, PaddleDownload, Settings } from '@/lib/types';
import { Button, Collapsible, Select, Slider, Switch, TextField } from '@/ui/controls';
import { notify } from '@/ui/host';

import { FrameStyleRows } from '../FrameStyleRows';
import { Group, Row } from '../settingsParts';

export default function OcrSettingsSection({
  settings,
  set,
  infoData,
}: {
  settings: Settings;
  set: (mutate: (d: Settings) => void) => void;
  infoData?: AppInfo;
}) {
  const { t } = useTranslation();
  const info = { data: infoData };
  const c = settings.capture;
  return (
    <>
    <Group
      id="ocr"
      title={t('settings.section.ocr')}
      note={
        settings.ocr.engine === 'siliconflow'
          ? t('settings.ocr.siliconflowNote')
          : info.data && !info.data.ocr.rapid
            ? t('settings.ocr.rapidMissing')
            : t('settings.ocr.note')
      }
    >
      <Row title={t('settings.ocr.engine')}>
        <Select
          value={settings.ocr.engine}
          options={[
            { value: 'rapid', label: `RapidOCR${info.data?.ocr.rapid === false ? ` (${t('settings.ocr.unavailable')})` : ''}` },
            ...(info.data?.ocr.paddle || settings.ocr.engine === 'paddle' ? [{ value: 'paddle' as const, label: 'PaddleOCR' }] : []),
            {
              value: 'siliconflow',
              label: `${t('settings.ocr.siliconflow')}${info.data?.ocr.siliconflow === false ? ` (${t('settings.ocr.needKey')})` : ''}`,
            },
            { value: 'system', label: `${t('settings.ocr.system')}${info.data?.ocr.system === false ? ` (${t('settings.ocr.unavailable')})` : ''}` },
          ]}
          onChange={(v) => set((d) => void (d.ocr.engine = v))}
        />
      </Row>
      {settings.ocr.engine === 'siliconflow' && (
        <SiliconFlowOcrRows settings={settings} set={set} status={info.data?.ocr} />
      )}
      <Row title={t('settings.ocr.autoCopy')} desc={t('settings.ocr.autoCopyDesc')}>
        <Switch checked={settings.ocr.autoCopy} onChange={(v) => set((d) => void (d.ocr.autoCopy = v))} />
      </Row>
      <Row title={t('settings.ocr.instant')} desc={t('settings.ocr.instantDesc')}>
        <Switch checked={c.ocrInstant} onChange={(v) => set((d) => void (d.capture.ocrInstant = v))} />
      </Row>
      <Row title={t('settings.ocr.maskOpacity')} desc={t('settings.ocr.maskOpacityDesc')}>
        <span className="set-row__value cn-numeric">{c.ocrMaskOpacity > 0 ? `${Math.round(c.ocrMaskOpacity * 100)}%` : t('settings.capture.noDim')}</span>
        <Slider value={Math.round(c.ocrMaskOpacity * 100)} min={0} max={80} onChange={(v) => set((d) => void (d.capture.ocrMaskOpacity = v / 100))} />
      </Row>
      <FrameStyleRows name={t('settings.frame.ocrName')} value={c.ocrFrame} onChange={(v) => set((d) => void (d.capture.ocrFrame = v))} />
      <Row title={t('settings.ocr.idle')} desc={t('settings.ocr.idleDesc')}>
        <Select
          value={String(settings.ocr.idleTimeoutMinutes)}
          options={[
            { value: '1', label: t('settings.ocr.minutes', { count: 1 }) },
            { value: '5', label: t('settings.ocr.minutes', { count: 5 }) },
            { value: '15', label: t('settings.ocr.minutes', { count: 15 }) },
            { value: '0', label: t('settings.ocr.never') },
          ]}
          onChange={(v) => set((d) => void (d.ocr.idleTimeoutMinutes = Number(v)))}
        />
      </Row>
      <Row title={t('settings.ocr.keepBreaks')}>
        <Switch checked={settings.ocr.keepLineBreaks} onChange={(v) => set((d) => void (d.ocr.keepLineBreaks = v))} />
      </Row>
      {/* 可下载的 PaddleOCR 引擎只有 Windows 版 */}
      {!isMac && <PaddleEngineRow status={info.data?.ocr} />}
      <LatexModelRow status={info.data?.ocr} />
    </Group>
    </>
  );
}

const SILICONFLOW_OCR_PRESETS = [
  { value: 'PaddlePaddle/PaddleOCR-VL-1.5', label: 'PaddleOCR-VL-1.5（0.9B · 109+ 多语言首选）', tag: '0.9B · 多语言' },
  { value: 'deepseek-ai/DeepSeek-OCR', label: 'DeepSeek-OCR（3B · 原位坐标框）', tag: '3B · 坐标框' },
  { value: 'Qwen/Qwen3-VL-8B-Instruct', label: 'Qwen3-VL-8B-Instruct（最新多语言极速）', tag: '8B · Qwen3' },
  { value: 'Qwen/Qwen3-VL-30B-A3B-Instruct', label: 'Qwen3-VL-30B-A3B-Instruct（MoE 均衡）', tag: '30B MoE' },
  { value: 'Qwen/Qwen3-VL-32B-Instruct', label: 'Qwen3-VL-32B-Instruct（旗舰多语言）', tag: '32B · 高精度' },
  { value: 'zai-org/GLM-4.6V', label: 'GLM-4.6V（智谱新一代多模态）', tag: 'GLM-4.6V' },
  { value: 'Qwen/Qwen2.5-VL-7B-Instruct', label: 'Qwen2.5-VL-7B-Instruct（经典轻量）', tag: '7B · 经典' },
  { value: 'PaddlePaddle/PaddleOCR-VL', label: 'PaddleOCR-VL（0.9B 经典版）', tag: '0.9B' },
] as const;

type SfProbeState =
  | { state: 'testing' }
  | { state: 'ok'; ms: number; preview: string }
  | { state: 'fail'; ms: number; error: string };

function sfLatencyTier(ms: number): 'fast' | 'mid' | 'slow' {
  if (ms < 1200) return 'fast';
  if (ms < 3000) return 'mid';
  return 'slow';
}

function formatSfLatency(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms} ms`;
}

function SiliconFlowOcrRows({
  settings,
  set,
  status,
}: {
  settings: Settings;
  set: (mutate: (d: Settings) => void) => void;
  status?: EngineStatus;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const secrets = useQuery({ queryKey: ['secrets'], queryFn: system.secrets });
  const [keyDraft, setKeyDraft] = useState('');
  const [savingKey, setSavingKey] = useState(false);
  const [probes, setProbes] = useState<Record<string, SfProbeState>>({});
  const [benchingAll, setBenchingAll] = useState(false);

  const curModel = settings.ocr.siliconflowModel || 'deepseek-ai/DeepSeek-OCR';
  const isPreset = SILICONFLOW_OCR_PRESETS.some((p) => p.value === curModel);
  const [customMode, setCustomMode] = useState(!isPreset);
  const [customModelDraft, setCustomModelDraft] = useState(curModel);
  const [baseUrlDraft, setBaseUrlDraft] = useState(settings.ocr.siliconflowBaseUrl || 'https://api.siliconflow.cn/v1');

  useEffect(() => {
    setCustomModelDraft(curModel);
    if (!SILICONFLOW_OCR_PRESETS.some((p) => p.value === curModel)) {
      setCustomMode(true);
    }
  }, [curModel]);

  useEffect(() => {
    setBaseUrlDraft(settings.ocr.siliconflowBaseUrl || 'https://api.siliconflow.cn/v1');
  }, [settings.ocr.siliconflowBaseUrl]);

  const savedMask = secrets.data?.siliconflow ?? null;
  const hasKey = Boolean(savedMask || status?.siliconflow);
  const keyDesc = savedMask
    ? t('settings.ocr.siliconflowKeySaved', { mask: savedMask })
    : status?.siliconflowFromAi
      ? t('settings.ocr.siliconflowKeyFromAi')
      : t('settings.ocr.siliconflowKeyDesc');

  const activeTargetModel = (customMode ? customModelDraft.trim() : curModel) || curModel;
  const curProbe = probes[activeTargetModel];

  const probeOne = async (modelId: string) => {
    const trimmed = modelId.trim();
    if (!trimmed) return;
    setProbes((p) => ({ ...p, [trimmed]: { state: 'testing' } }));
    try {
      const res = await ocr.siliconflowProbe(trimmed, baseUrlDraft.trim() || undefined);
      if (res.ok) {
        setProbes((p) => ({
          ...p,
          [trimmed]: { state: 'ok', ms: res.latencyMs, preview: res.preview },
        }));
      } else {
        setProbes((p) => ({
          ...p,
          [trimmed]: {
            state: 'fail',
            ms: res.latencyMs,
            error: res.error ?? t('settings.translate.probeFail'),
          },
        }));
      }
    } catch (err) {
      setProbes((p) => ({
        ...p,
        [trimmed]: {
          state: 'fail',
          ms: 0,
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  };

  const benchPresets = async () => {
    if (benchingAll) return;
    if (!hasKey) {
      notify.info(t('settings.ocr.siliconflowNeedKeyFirst'));
      return;
    }
    const list = SILICONFLOW_OCR_PRESETS.map((p) => p.value);
    setBenchingAll(true);
    setProbes((prev) => {
      const next = { ...prev };
      for (const id of list) next[id] = { state: 'testing' };
      return next;
    });
    try {
      // 2 路并发，兼顾测速速度与硅基流动 RPM 限频安全
      const queue = [...list];
      const workers = Array.from({ length: 2 }, async () => {
        while (queue.length > 0) {
          const id = queue.shift();
          if (id) await probeOne(id);
        }
      });
      await Promise.all(workers);
    } finally {
      setBenchingAll(false);
    }
  };

  const testedPresetEntries = SILICONFLOW_OCR_PRESETS.filter((p) => probes[p.value]);
  const fastestSf = testedPresetEntries
    .flatMap((p) => {
      const st = probes[p.value];
      return st?.state === 'ok' ? [{ id: p.value as string, ms: st.ms }] : [];
    })
    .sort((a, b) => a.ms - b.ms)[0];

  const saveKey = async () => {
    const trimmed = keyDraft.trim();
    if (!trimmed) return;
    setSavingKey(true);
    try {
      await system.setSecret('siliconflow', trimmed);
      setKeyDraft('');
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['secrets'] }),
        qc.invalidateQueries({ queryKey: ['app-info'] }),
        qc.invalidateQueries({ queryKey: ['ocr-status'] }),
      ]);
      notify.success(t('settings.ocr.siliconflowKeyUpdated'));
    } catch (err) {
      notify.error(err);
    } finally {
      setSavingKey(false);
    }
  };

  const clearKey = async () => {
    setSavingKey(true);
    try {
      await system.setSecret('siliconflow', null);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['secrets'] }),
        qc.invalidateQueries({ queryKey: ['app-info'] }),
        qc.invalidateQueries({ queryKey: ['ocr-status'] }),
      ]);
      notify.success(t('settings.ocr.siliconflowKeyCleared'));
    } catch (err) {
      notify.error(err);
    } finally {
      setSavingKey(false);
    }
  };

  return (
    <>
      <Row title={t('settings.ocr.siliconflowModel')} desc={t('settings.ocr.siliconflowModelDesc')}>
        <Select
          value={customMode ? '__custom__' : curModel}
          options={[
            ...SILICONFLOW_OCR_PRESETS.map((p) => ({ value: p.value, label: p.label })),
            { value: '__custom__', label: t('settings.ocr.siliconflowCustomModel') },
          ]}
          onChange={(v) => {
            if (v === '__custom__') {
              setCustomMode(true);
            } else {
              setCustomMode(false);
              set((d) => void (d.ocr.siliconflowModel = v));
            }
          }}
        />
      </Row>
      {customMode && (
        <Row title={t('settings.ocr.siliconflowCustomModelId')} desc={t('settings.ocr.siliconflowCustomModelIdDesc')}>
          <TextField
            value={customModelDraft}
            placeholder="deepseek-ai/DeepSeek-OCR"
            style={{ width: 260 }}
            onChange={(e) => setCustomModelDraft(e.target.value)}
            onBlur={() => {
              const v = customModelDraft.trim();
              if (v && v !== settings.ocr.siliconflowModel) {
                set((d) => void (d.ocr.siliconflowModel = v));
              }
            }}
          />
        </Row>
      )}
      <Row title={t('settings.ocr.siliconflowKey')} desc={keyDesc}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <TextField
            type="password"
            value={keyDraft}
            placeholder={savedMask ? t('settings.translate.changeKey') : 'sk-...'}
            style={{ width: 170 }}
            onChange={(e) => setKeyDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') void saveKey();
            }}
          />
          <Button size="sm" loading={savingKey} disabled={!keyDraft.trim()} onClick={() => void saveKey()}>
            {t('common.save')}
          </Button>
          {savedMask && (
            <Button size="sm" variant="ghost" disabled={savingKey} onClick={() => void clearKey()}>
              {t('settings.translate.clear')}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void system.openUrl('https://cloud.siliconflow.cn/account/ak').catch(notify.error)}
          >
            {t('settings.ocr.siliconflowGetKey')}
          </Button>
        </div>
      </Row>
      <Row title={t('settings.ocr.siliconflowBaseUrl')} desc={t('settings.ocr.siliconflowBaseUrlDesc')}>
        <TextField
          value={baseUrlDraft}
          placeholder="https://api.siliconflow.cn/v1"
          style={{ width: 260 }}
          onChange={(e) => setBaseUrlDraft(e.target.value)}
          onBlur={() => {
            const v = baseUrlDraft.trim() || 'https://api.siliconflow.cn/v1';
            setBaseUrlDraft(v);
            if (v !== settings.ocr.siliconflowBaseUrl) {
              set((d) => void (d.ocr.siliconflowBaseUrl = v));
            }
          }}
        />
      </Row>
      <Row
        title={t('settings.ocr.siliconflowLatency')}
        desc={
          curProbe?.state === 'ok'
            ? t('settings.ocr.siliconflowLatencyOk', {
                model: activeTargetModel.split('/').pop() ?? activeTargetModel,
                ms: formatSfLatency(curProbe.ms),
                preview: curProbe.preview || 'OK',
              })
            : curProbe?.state === 'fail'
              ? curProbe.error
              : fastestSf
                ? t('settings.ocr.siliconflowFastest', {
                    model: fastestSf.id.split('/').pop() ?? fastestSf.id,
                    ms: formatSfLatency(fastestSf.ms),
                  })
                : t('settings.ocr.siliconflowLatencyDesc')
        }
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {curProbe && curProbe.state !== 'testing' && (
            curProbe.state === 'ok' ? (
              <span
                className="latency-pill cn-numeric"
                data-tier={sfLatencyTier(curProbe.ms)}
                title={curProbe.preview ? `OCR: ${curProbe.preview}` : undefined}
              >
                <i className="latency-pill__dot" />
                {formatSfLatency(curProbe.ms)}
              </span>
            ) : (
              <span className="latency-pill" data-tier="fail" title={curProbe.error}>
                <i className="latency-pill__dot" />
                {t('settings.translate.probeFail')}
              </span>
            )
          )}
          <Button
            size="sm"
            variant="ghost"
            icon={Gauge}
            loading={curProbe?.state === 'testing'}
            disabled={!hasKey || benchingAll}
            onClick={() => void probeOne(activeTargetModel)}
          >
            {t('settings.ocr.siliconflowProbeOne')}
          </Button>
          <Button
            size="sm"
            icon={ListChecks}
            loading={benchingAll}
            disabled={!hasKey}
            onClick={() => void benchPresets()}
          >
            {benchingAll ? t('settings.ocr.siliconflowBenching') : t('settings.ocr.siliconflowBenchAll')}
          </Button>
        </div>
      </Row>
      <Collapsible open={testedPresetEntries.length > 0}>
        <div className="sf-bench">
          {SILICONFLOW_OCR_PRESETS.map((preset) => {
            const st = probes[preset.value];
            if (!st) return null;
            const selected = !customMode && curModel === preset.value;
            const isFastest = fastestSf?.id === preset.value;
            return (
              <div key={preset.value} className="sf-bench__row" data-selected={selected || undefined}>
                <div className="sf-bench__info">
                  <span className="sf-bench__name">{preset.value.split('/').pop()}</span>
                  <span className="sf-bench__tag">{preset.tag}</span>
                  {isFastest && (
                    <span className="sf-bench__best">{t('settings.ocr.siliconflowFastestBadge')}</span>
                  )}
                </div>
                <div className="sf-bench__right">
                  {st.state === 'testing' ? (
                    <span className="sf-bench__pending">{t('settings.ocr.siliconflowTesting')}</span>
                  ) : st.state === 'ok' ? (
                    <span
                      className="latency-pill cn-numeric"
                      data-tier={sfLatencyTier(st.ms)}
                      title={st.preview ? `OCR: ${st.preview}` : undefined}
                    >
                      <i className="latency-pill__dot" />
                      {formatSfLatency(st.ms)}
                    </span>
                  ) : (
                    <span className="latency-pill" data-tier="fail" title={st.error}>
                      <i className="latency-pill__dot" />
                      {t('settings.translate.probeFail')}
                    </span>
                  )}
                  <Button
                    size="sm"
                    variant={selected ? 'secondary' : 'ghost'}
                    disabled={selected || st.state === 'testing'}
                    onClick={() => {
                      setCustomMode(false);
                      set((d) => void (d.ocr.siliconflowModel = preset.value));
                    }}
                  >
                    {selected ? t('settings.ocr.siliconflowCurrent') : t('settings.ocr.siliconflowUseModel')}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </Collapsible>
    </>
  );
}

function PaddleEngineRow({ status }: { status?: EngineStatus }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [dl, setDl] = useState<PaddleDownload | null>(null);
  useEvent('ocr-engine-download', (p) => {
    setDl(p);
    if (!p.stage) void qc.invalidateQueries({ queryKey: ['app-info'] });
  });
  const cur = dl ?? status?.paddleDownload;
  const busy = !!cur?.stage;
  let desc = t('settings.ocr.paddleDesc');
  if (status && !status.avx) desc = t('settings.ocr.paddleNoAvx');
  else if (cur?.stage === 'downloading') desc = t('settings.ocr.paddleDownloading', { percent: Math.round((cur.progress ?? 0) * 100) });
  else if (cur?.stage === 'extracting') desc = t('settings.ocr.paddleExtracting');
  else if (cur?.error) desc = t('settings.ocr.paddleFailed', { error: cur.error });
  else if (status?.paddle) desc = t('settings.ocr.paddleInstalled');
  return (
    <Row title={t('settings.ocr.paddle')} desc={desc}>
      {status?.paddle && !busy ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            void ocr
              .paddleRemove()
              .then(() => qc.invalidateQueries({ queryKey: ['app-info'] }))
              .catch(notify.error)
          }
        >
          {t('settings.ocr.remove')}
        </Button>
      ) : (
        <Button size="sm" loading={busy} disabled={!status?.avx || busy} onClick={() => void ocr.paddleInstall().catch(() => undefined)}>
          {t('settings.ocr.download')}
        </Button>
      )}
    </Row>
  );
}

/** 本地公式识别模型：下载（带进度）/ 已安装可删除 / 这台电脑用不了 */
function LatexModelRow({ status }: { status?: EngineStatus }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [dl, setDl] = useState<PaddleDownload | null>(null);
  useEvent('ocr-latex-download', (p) => {
    setDl(p);
    if (!p.stage) void qc.invalidateQueries({ queryKey: ['app-info'] });
  });
  const cur = dl ?? status?.latexDownload;
  const busy = !!cur?.stage;
  const size = Math.round((status?.latexSize ?? 0) / 1_000_000);
  let desc = t('settings.ocr.latexDesc', { size });
  if (status && !status.latexSupported) desc = t('settings.ocr.latexUnsupported');
  else if (cur?.stage === 'downloading') desc = t('settings.ocr.paddleDownloading', { percent: Math.round((cur.progress ?? 0) * 100) });
  else if (cur?.stage === 'extracting') desc = t('settings.ocr.paddleExtracting');
  else if (cur?.error) desc = t('settings.ocr.paddleFailed', { error: cur.error });
  else if (status?.latex) desc = t('settings.ocr.latexInstalled');
  return (
    <Row title={t('settings.ocr.latex')} desc={desc}>
      {status?.latex && !busy ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            void ocr
              .latexRemove()
              .then(() => qc.invalidateQueries({ queryKey: ['app-info'] }))
              .catch(notify.error)
          }
        >
          {t('settings.ocr.remove')}
        </Button>
      ) : (
        <Button size="sm" loading={busy} disabled={!status?.latexSupported || busy} onClick={() => void ocr.latexInstall().catch(() => undefined)}>
          {t('settings.ocr.download')}
        </Button>
      )}
    </Row>
  );
}
