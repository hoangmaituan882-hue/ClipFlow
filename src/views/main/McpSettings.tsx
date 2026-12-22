// 设置 → AI 工具（MCP）：让 Claude Code、Codex、Cursor、Claude Desktop、Antigravity 等外部 AI 工具
// 安全连接本机剪贴板、截图库/OCR、边缘便签及（授权后的）屏幕时间与 Life 手记。

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, CheckCircle2, ChevronDown, Copy, RefreshCw, XCircle } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { capture, system } from '@/lib/ipc';
import type { McpSelfTestResult, McpStatus, McpToolInfo, Settings } from '@/lib/types';
import { Button, Collapsible, Segmented, Switch, TextField } from '@/ui/controls';
import { confirmDialog, notify } from '@/ui/overlays';

import { Group, Row } from './settingsParts';

type Client = 'claudeCode' | 'claudeDesktop' | 'cursor' | 'codex' | 'generic';

const CATEGORY_ORDER = ['clipboard', 'ocr', 'notes', 'screen_memory'] as const;

/** 各个客户端的配置写法。能填网址的直接连本机 Streamable HTTP 服务；子进程客户端走 `--mcp` 桥接 */
function snippet(client: Client, s: McpStatus): string {
  switch (client) {
    case 'claudeCode':
      return `claude mcp add --transport http dato-ocr ${s.url} --header "Authorization: Bearer ${s.token}"`;
    case 'claudeDesktop':
      return JSON.stringify({ mcpServers: { 'dato-ocr': { command: s.command, args: ['--mcp'] } } }, null, 2);
    case 'cursor':
      return JSON.stringify({ mcpServers: { 'dato-ocr': { url: s.url, headers: { Authorization: `Bearer ${s.token}` } } } }, null, 2);
    case 'codex':
      return `[mcp_servers.dato-ocr]\ncommand = ${JSON.stringify(s.command)}\nargs = ["--mcp"]`;
    case 'generic':
      return JSON.stringify(
        {
          mcpServers: {
            clipflow: {
              url: s.url,
              headers: { Authorization: `Bearer ${s.token}` },
            },
          },
        },
        null,
        2,
      );
  }
}

function formatCallTime(atMs: number): string {
  const dt = new Date(atMs);
  return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}:${String(dt.getSeconds()).padStart(2, '0')}`;
}

export function McpSettingsGroup({
  settings,
  set,
}: {
  settings: Settings;
  set: (mutate: (d: Settings) => void) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const mcp = settings.mcp;
  const [client, setClient] = useState<Client>('claudeCode');
  const [portDraft, setPortDraft] = useState(String(mcp.port || 47390));
  const [toolsOpen, setToolsOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<McpSelfTestResult | null>(null);

  useEffect(() => {
    setPortDraft(String(mcp.port || 47390));
  }, [mcp.port]);

  // 权限或端口变更时同步刷新状态与能力清单
  const status = useQuery({
    queryKey: ['mcp-status', mcp.enabled, mcp.port, mcp.allowWrite, mcp.allowScreenMemory],
    queryFn: system.mcpStatus,
    refetchInterval: (q) => (mcp.enabled && !q.state.data?.running && !q.state.data?.error ? 800 : false),
  });
  const s = status.data;
  const copy = (text: string) =>
    void capture.writeText(text).then(() => notify.success(t('clip.copied')), notify.error);

  const commitPort = () => {
    const parsed = Number.parseInt(portDraft.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 1024 || parsed > 65535) {
      notify.error(t('settings.mcp.portInvalid'));
      setPortDraft(String(mcp.port || 47390));
      return;
    }
    if (parsed !== mcp.port) {
      setTestResult(null);
      set((d) => void (d.mcp.port = parsed));
    }
  };

  const runSelfTest = async () => {
    if (testing) return;
    setTesting(true);
    try {
      const res = await system.mcpSelfTest();
      setTestResult(res);
      void qc.invalidateQueries({ queryKey: ['mcp-status'] });
    } catch (err) {
      setTestResult({
        ok: false,
        protocolVersion: '',
        serverName: '',
        toolCount: 0,
        resourceCount: 0,
        promptCount: 0,
        latencyMs: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const groupedTools = useMemo(() => {
    const tools = s?.tools ?? [];
    const byCat = new Map<string, McpToolInfo[]>();
    for (const item of tools) {
      const list = byCat.get(item.category) ?? [];
      list.push(item);
      byCat.set(item.category, list);
    }
    return CATEGORY_ORDER.map((cat) => ({
      cat,
      items: byCat.get(cat) ?? [],
    })).filter((g) => g.items.length > 0);
  }, [s?.tools]);

  const enabledToolCount = useMemo(
    () => (s?.tools ?? []).filter((item) => item.enabled).length,
    [s?.tools],
  );

  return (
    <Group id="mcp" title={t('settings.section.mcp')} note={t('settings.mcp.note')}>
      <Row title={t('settings.mcp.enabled')} desc={t('settings.mcp.enabledDesc')}>
        <Switch
          checked={mcp.enabled}
          onChange={(v) => {
            setTestResult(null);
            set((d) => void (d.mcp.enabled = v));
          }}
        />
      </Row>
      <Row title={t('settings.mcp.allowWrite')} desc={t('settings.mcp.allowWriteDesc')}>
        <Switch checked={mcp.allowWrite} onChange={(v) => set((d) => void (d.mcp.allowWrite = v))} />
      </Row>
      <Row title={t('settings.mcp.allowScreenMemory')} desc={t('settings.mcp.allowScreenMemoryDesc')}>
        <Switch
          checked={Boolean(mcp.allowScreenMemory)}
          onChange={(v) => set((d) => void (d.mcp.allowScreenMemory = v))}
        />
      </Row>
      <Row title={t('settings.mcp.port')} desc={t('settings.mcp.portDesc')}>
        <TextField
          type="text"
          inputMode="numeric"
          className="mcp-port-input cn-mono"
          value={portDraft}
          onChange={(e) => setPortDraft(e.target.value.replace(/[^\d]/g, '').slice(0, 5))}
          onBlur={commitPort}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.currentTarget.blur();
            }
          }}
        />
      </Row>

      {mcp.enabled && s && (
        <>
          <Row title={t('settings.mcp.status')}>
            <div className="mcp-status-ctrl">
              {s.error ? (
                <span className="set-row__error">{s.error}</span>
              ) : s.running ? (
                <span className="set-row__ok">{t('settings.mcp.running', { url: s.url })}</span>
              ) : (
                <span className="set-row__value">{t('settings.mcp.starting')}</span>
              )}
              {s.running && (
                <Button size="sm" icon={Activity} loading={testing} onClick={() => void runSelfTest()}>
                  {testing ? t('settings.mcp.testing') : t('settings.mcp.test')}
                </Button>
              )}
            </div>
          </Row>

          {testResult && (
            <div className={`mcp-test-banner${testResult.ok ? ' is-ok' : ' is-err'}`} role="status">
              {testResult.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
              <span>
                {testResult.ok
                  ? t('settings.mcp.testOk', {
                      version: testResult.protocolVersion,
                      tools: testResult.toolCount,
                      resources: testResult.resourceCount,
                      prompts: testResult.promptCount,
                      ms: testResult.latencyMs,
                    })
                  : testResult.error}
              </span>
            </div>
          )}

          <Row title={t('settings.mcp.token')} desc={t('settings.mcp.tokenDesc')}>
            <span className="set-row__value cn-mono">{`${s.token.slice(0, 6)}…${s.token.slice(-4)}`}</span>
            <Button size="sm" icon={Copy} onClick={() => copy(s.token)}>
              {t('common.copy')}
            </Button>
            <Button
              size="sm"
              icon={RefreshCw}
              onClick={() =>
                void confirmDialog({ title: t('settings.mcp.regenerateAsk'), body: t('settings.mcp.regenerateBody') })
                  .then((ok) =>
                    ok
                      ? system.mcpRegenerateToken().then(() => {
                          setTestResult(null);
                          void qc.invalidateQueries({ queryKey: ['mcp-status'] });
                        })
                      : undefined,
                  )
                  .catch(notify.error)
              }
            >
              {t('settings.mcp.regenerate')}
            </Button>
          </Row>

          {/* 开放工具与权限状态一览（默认折叠保持设置页清爽） */}
          <div className="set-row set-row--stack">
            <div className="mcp-cap-head">
              <div className="set-row__label">
                <div className="set-row__title">{t('settings.mcp.capabilities')}</div>
                <div className="set-row__desc">
                  {t('settings.mcp.capabilitiesDesc', {
                    enabled: enabledToolCount,
                    total: s.toolCount,
                    resources: s.resourceCount,
                    prompts: s.promptCount,
                  })}
                </div>
              </div>
              <Button size="sm" onClick={() => setToolsOpen((v) => !v)}>
                <span>{toolsOpen ? t('settings.mcp.hideTools') : t('settings.mcp.showTools')}</span>
                <ChevronDown
                  size={13}
                  style={{
                    transform: toolsOpen ? 'rotate(180deg)' : 'none',
                    transition: 'transform 160ms ease',
                  }}
                />
              </Button>
            </div>

            <Collapsible open={toolsOpen}>
              <div className="mcp-cap-grid">
                {groupedTools.map((group) => (
                  <div key={group.cat} className="mcp-cap-group">
                    <div className="mcp-cap-group__title">{t(`settings.mcp.cat.${group.cat}`)}</div>
                    <div className="mcp-cap-list">
                      {group.items.map((tool) => (
                        <div key={tool.name} className={`mcp-tool-row${tool.enabled ? '' : ' is-off'}`}>
                          <code className="cn-mono">{tool.name}</code>
                          <span className="mcp-tool-row__title">{tool.title}</span>
                          <span
                            className={`mcp-tool-badge ${
                              !tool.enabled ? 'is-off' : tool.readOnly ? 'is-ro' : 'is-rw'
                            }`}
                          >
                            {!tool.enabled
                              ? t('settings.mcp.badge.off')
                              : tool.readOnly
                                ? t('settings.mcp.badge.ro')
                                : t('settings.mcp.badge.rw')}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </Collapsible>
          </div>

          {s.recentCalls.length > 0 && (
            <div className="set-row set-row--stack">
              <div className="mcp-cap-head">
                <div className="set-row__label">
                  <div className="set-row__title">{t('settings.mcp.recent')}</div>
                  <div className="set-row__desc">{t('settings.mcp.recentDesc')}</div>
                </div>
                <Button
                  size="sm"
                  icon={RefreshCw}
                  onClick={() => void qc.invalidateQueries({ queryKey: ['mcp-status'] })}
                >
                  {t('settings.mcp.refresh')}
                </Button>
              </div>
              <div className="mcp-recent-list">
                {s.recentCalls.slice(0, 6).map((call, idx) => (
                  <div key={`${call.atMs}-${idx}`} className="mcp-recent-item">
                    <span className={`mcp-recent-dot${call.ok ? ' is-ok' : ' is-err'}`} aria-hidden="true" />
                    <code className="cn-mono">{call.tool}</code>
                    {call.errorBrief && <span className="mcp-recent-err cn-truncate">{call.errorBrief}</span>}
                    <span className="mcp-recent-meta cn-numeric">
                      {call.elapsedMs}ms · {formatCallTime(call.atMs)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="set-row set-row--stack">
            <div className="set-row__label">
              <div className="set-row__title">{t('settings.mcp.setup')}</div>
              <div className="set-row__desc">{t(`settings.mcp.where.${client}`)}</div>
            </div>
            <Segmented
              value={client}
              options={(['claudeCode', 'claudeDesktop', 'cursor', 'codex', 'generic'] as Client[]).map((c) => ({
                value: c,
                label: t(`settings.mcp.clients.${c}`),
              }))}
              onChange={setClient}
            />
            <div className="mcp-snippet">
              <pre className="cn-mono cn-selectable">{snippet(client, s)}</pre>
              <Button size="sm" icon={Copy} onClick={() => copy(snippet(client, s))}>
                {t('common.copy')}
              </Button>
            </div>
          </div>
        </>
      )}
    </Group>
  );
}
