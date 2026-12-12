// ScreenMemo 风格「设置 > AI」页面（统一复用 ClipFlow 的 `settings.ai.providers` 与 DPAPI 加密密钥存储）。
// 版权说明：信息架构（「用途模型」+「动态归纳与合并」+「模型服务」）参考 ScreenMemoDesktop (AGPL-3.0-only)。

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bot,
  ChevronDown,
  KeyRound,
  Plus,
  Radar,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ai } from '@/lib/ipc';
import { useSettings, useSettingsStore } from '@/lib/settings';
import type { AiProvider, Settings } from '@/lib/types';
import { Collapsible, Segmented, Select, Switch } from '@/ui/controls';
import { DropdownMenu, notify, promptDialog } from '@/ui/overlays';
import { normalizeAiBaseUrl } from '@/views/main/aiUrl';

const PROVIDER_PRESETS: { name: string; en?: string; kind: AiProvider['kind']; baseUrl: string }[] = [
  { name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1' },
  { name: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com' },
  { name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1' },
  { name: '通义千问', en: 'Qwen (Tongyi)', kind: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
  { name: 'Kimi', kind: 'openai', baseUrl: 'https://api.moonshot.cn/v1' },
  { name: '智谱 GLM', en: 'Zhipu GLM', kind: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
  { name: '硅基流动', en: 'SiliconFlow', kind: 'openai', baseUrl: 'https://api.siliconflow.cn/v1' },
  { name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1' },
  { name: 'Ollama（本机）', en: 'Ollama (Local)', kind: 'openai', baseUrl: 'http://localhost:11434/v1' },
];

const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 10);

export function ScreenTimeAiSettings() {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const qc = useQueryClient();
  const settings = useSettings();
  const updateSettings = useSettingsStore((s) => s.update);

  const keys = useQuery({ queryKey: ['ai-keys'], queryFn: ai.keys });
  const [detected, setDetected] = useState<Record<string, string[]>>({});
  const [detecting, setDetecting] = useState<string | null>(null);

  const mutate = (fn: (draft: Settings) => void) => {
    if (!settings) return;
    void updateSettings(fn).catch(notify.error);
  };

  const providers = settings?.ai.providers ?? [];
  const sr = settings?.screenRecord;

  const allModels = useMemo(
    () =>
      providers
        .filter((p) => p.enabled)
        .flatMap((p) => p.models.map((m) => ({ value: `${p.id}/${m}`, label: `${p.name} · ${m}` }))),
    [providers],
  );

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
    await ai.setKey(p.id, value.trim() || null).catch(notify.error);
    void qc.invalidateQueries({ queryKey: ['ai-keys'] });
    notify.success(isZh ? '密钥已加密保存至本机' : 'API key encrypted locally');
  };

  const detectModels = async (p: AiProvider) => {
    setDetecting(p.id);
    try {
      const list = await ai.models(p.id);
      setDetected((prev) => ({ ...prev, [p.id]: list }));
      if (list.length === 0) {
        notify.info(isZh ? '未拉取到模型列表，可点右侧 + 手动填入模型名' : 'No models returned; add manually');
      } else {
        notify.success(isZh ? `已拉取 ${list.length} 个模型，点击下方标签即可启用` : `Found ${list.length} models`);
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
      placeholder: 'gpt-4o-mini / qwen2.5-vl-72b-instruct',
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

  return (
    <div className="st-ais-page">
      <header className="st-ais-head">
        <h1>AI</h1>
        <p>
          {isZh
            ? '各功能用的模型、模型服务与动态合并策略；密钥只保存在本机（与主设置共享同一套加密服务商）。'
            : 'Purpose models, providers, and dynamics merge rules; API keys are stored encrypted locally.'}
        </p>
      </header>

      {/* 区块 1：用途模型（复刻 ScreenMemo 设置 > AI 顶部卡片） */}
      <section className="st-ais-section">
        <div className="st-ais-sec-head">
          <h2>{isZh ? '用途模型' : 'Purpose Models'}</h2>
          <span>{isZh ? '模型来自下面已连接的服务，可以各不相同' : 'Pick models from your connected services below'}</span>
        </div>

        <div className="st-ais-card">
          {/* 对话 */}
          <div className="st-ais-purpose-row">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '对话' : 'Chat'}</strong>
              <span>{isZh ? 'AI 助手的对话、检索记忆与工具调用' : 'AI Assistant chat & local screen memory retrieval'}</span>
            </div>
            <div className="st-ais-purpose-ctrl">
              {allModels.length === 0 ? (
                <span className="st-ais-dashed-slot">
                  <i aria-hidden="true" />
                  <span>{isZh ? '先在下面添加模型服务' : 'Add a model service below'}</span>
                </span>
              ) : (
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
                    { value: '', label: isZh ? '跟随全局默认模型（推荐）' : 'Follow global default model' },
                    ...allModels,
                  ]}
                />
              )}
            </div>
          </div>

          {/* 动态归纳 */}
          <div className="st-ais-purpose-row">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '动态归纳' : 'Moments Summarization'}</strong>
              <span>
                {isZh
                  ? '看截图写动态卡片，动态合并也用它；需要能看图的模型'
                  : 'Reads screenshots to write & merge moment cards; requires a vision-capable model'}
              </span>
            </div>
            <div className="st-ais-purpose-ctrl">
              {allModels.length === 0 ? (
                <span className="st-ais-dashed-slot">
                  <i aria-hidden="true" />
                  <span>{isZh ? '先在下面添加模型服务' : 'Add a model service below'}</span>
                </span>
              ) : (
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
              )}
            </div>
          </div>

          {/* 图片生成（可选） */}
          <div className="st-ais-purpose-row">
            <div className="st-ais-purpose-info">
              <strong>{isZh ? '图片生成' : 'Image Generation'}</strong>
              <span>{isZh ? '扩展用途预留，可以不设置' : 'Optional image generation slot'}</span>
            </div>
            <div className="st-ais-purpose-ctrl">
              {allModels.length === 0 ? (
                <span className="st-ais-dashed-slot">
                  <i aria-hidden="true" />
                  <span>{isZh ? '先在下面添加模型服务' : 'Add a model service below'}</span>
                </span>
              ) : (
                <Select
                  size="lg"
                  ariaLabel={isZh ? '图片生成模型' : 'Image model'}
                  value={allModels.some((m) => m.value === sr.imageModel) ? sr.imageModel : ''}
                  onChange={(v) =>
                    mutate((d) => {
                      d.screenRecord.imageModel = v;
                    })
                  }
                  options={[
                    { value: '', label: isZh ? '不设置' : 'Not set' },
                    ...allModels,
                  ]}
                />
              )}
            </div>
          </div>
        </div>
      </section>

      {/* 区块 2：动态分段与语义合并参数 */}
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

      {/* 区块 3：模型服务（复刻 ScreenMemo 空态卡片 + 已连接服务列表） */}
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
                ? '选一个服务商、填好密钥，就可以自动拉取它的全部模型，同时供动态归纳、AI 助手与全局 AI 对话使用。'
                : 'Pick a provider, enter your API key, and fetch its models for Moments summarization and AI Assistant.'}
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

                  {/* 模型列表与拉取 */}
                  <div className="st-ais-models-bar">
                    <span className="st-ais-models-label">
                      <Sparkles size={12} />
                      <span>
                        {isZh ? `已启用模型 (${p.models.length})` : `Enabled Models (${p.models.length})`}
                      </span>
                    </span>
                    <div style={{ display: 'flex', gap: 6 }}>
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
