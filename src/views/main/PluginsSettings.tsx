// 设置 → 插件商店（功能插件）：通过 GitHub 仓库拉取下载轻量伴侣插件，展示版本、实测/参考内存、技术栈与介绍。

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpCircle,
  Cpu,
  Download,
  ExternalLink,
  FolderInput,
  FolderOpen,
  Gauge,
  HardDrive,
  Layers,
  Link2,
  Play,
  Puzzle,
  RefreshCw,
  Square,
  Tag,
  Trash2,
  Unlink,
  type LucideIcon,
} from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { formatBytes } from '@/lib/format';
import { plugins as pluginIpc, system } from '@/lib/ipc';
import type { PluginDownloadProgress, PluginInfo, PluginPref, Settings } from '@/lib/types';
import { Button, Switch } from '@/ui/controls';
import { confirmDialog, notify } from '@/ui/overlays';

import { Group, Row } from './settingsParts';

const PLUGIN_ICONS: Record<string, LucideIcon> = {
  gauge: Gauge,
  download: Download,
};

const DEFAULT_PREF: PluginPref = {
  showInSidebar: true,
  autoStart: false,
  stopOnExit: false,
  linkedPath: null,
};

export function pluginIconOf(key: string): LucideIcon {
  return PLUGIN_ICONS[key] ?? Puzzle;
}

export function PluginsSettingsGroup({
  settings,
  set,
}: {
  settings: Settings;
  set: (mutate: (d: Settings) => void) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [checkingRemote, setCheckingRemote] = useState(false);
  const [progressMap, setProgressMap] = useState<Record<string, PluginDownloadProgress>>({});

  const listQuery = useQuery({
    queryKey: ['plugins-list'],
    queryFn: pluginIpc.list,
    refetchOnWindowFocus: true,
    // 仅当有插件处于运行中时，每 3 秒刷新实测内存；未运行时零轮询
    refetchInterval: (q) => ((q.state.data ?? []).some((p) => p.running) ? 3000 : false),
  });

  useEvent('plugins-changed', () => {
    void qc.invalidateQueries({ queryKey: ['plugins-list'] });
  });

  useEvent('plugins-download-progress', (ev) => {
    setProgressMap((prev) => {
      if (ev.stage === 'done') {
        const next = { ...prev };
        delete next[ev.id];
        return next;
      }
      return { ...prev, [ev.id]: ev };
    });
  });

  const items = listQuery.data ?? [];

  const updatePref = (id: string, mutate: (pref: PluginPref) => void) => {
    set((d) => {
      if (!d.plugins) d.plugins = { items: {} };
      if (!d.plugins.items) d.plugins.items = {};
      const cur = d.plugins.items[id] ?? { ...DEFAULT_PREF };
      const next = { ...DEFAULT_PREF, ...cur };
      mutate(next);
      d.plugins.items[id] = next;
    });
  };

  const withBusy = async (id: string, fn: () => Promise<void>) => {
    if (busyId) return;
    setBusyId(id);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ['plugins-list'] });
    } catch (err) {
      notify.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleCheckRemote = async () => {
    if (checkingRemote) return;
    setCheckingRemote(true);
    try {
      const updated = await pluginIpc.checkRemote();
      qc.setQueryData(['plugins-list'], updated);
      const hasUpd = updated.some((p) => p.updateAvailable);
      notify.success(
        hasUpd ? t('settings.plugins.updateFound') : t('settings.plugins.remoteSynced'),
      );
    } catch (err) {
      notify.error(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingRemote(false);
    }
  };

  const handleDownloadInstall = (item: PluginInfo) =>
    void withBusy(item.id, async () => {
      const result = await pluginIpc.downloadInstall(item.id);
      notify.success(
        item.installed
          ? t('settings.plugins.updated', { name: item.name, version: result.version })
          : t('settings.plugins.downloaded', { name: item.name, version: result.version }),
      );
    });

  const handleLaunch = (item: PluginInfo) =>
    void withBusy(item.id, async () => {
      await pluginIpc.launch(item.id);
      notify.success(
        item.running
          ? t('settings.plugins.focused', { name: item.name })
          : t('settings.plugins.launched', { name: item.name }),
      );
    });

  const handleStop = (item: PluginInfo) =>
    void withBusy(item.id, async () => {
      await pluginIpc.stop(item.id);
      notify.success(t('settings.plugins.stopped', { name: item.name }));
    });

  const handlePickImport = (item: PluginInfo) =>
    void withBusy(item.id, async () => {
      const picked = await pluginIpc.pickExe();
      if (!picked) return;
      await pluginIpc.importLocal(item.id, picked);
      notify.success(t('settings.plugins.imported', { name: item.name }));
    });

  const handlePickLink = (item: PluginInfo) =>
    void withBusy(item.id, async () => {
      const picked = await pluginIpc.pickExe();
      if (!picked) return;
      await pluginIpc.linkLocal(item.id, picked);
      notify.success(t('settings.plugins.linked', { name: item.name }));
    });

  const handleUninstall = async (item: PluginInfo) => {
    const isLinked = item.installMode === 'linked';
    const ok = await confirmDialog({
      title: isLinked
        ? t('settings.plugins.unlinkTitle', { name: item.name })
        : t('settings.plugins.uninstallTitle', { name: item.name }),
      body: isLinked
        ? t('settings.plugins.unlinkMessage', { name: item.name })
        : t('settings.plugins.uninstallMessage', { name: item.name }),
      confirmLabel: isLinked ? t('settings.plugins.unlink') : t('settings.plugins.uninstall'),
      danger: !isLinked,
    });
    if (!ok) return;
    await withBusy(item.id, async () => {
      await pluginIpc.uninstall(item.id, true);
      notify.success(
        isLinked
          ? t('settings.plugins.unlinked', { name: item.name })
          : t('settings.plugins.uninstalled', { name: item.name }),
      );
    });
  };

  return (
    <Group id="plugins" title={t('settings.section.plugins')} note={t('settings.plugins.note')}>
      <Row title={t('settings.plugins.catalogTitle')} desc={t('settings.plugins.catalogDesc')}>
        <Button
          size="sm"
          icon={RefreshCw}
          disabled={checkingRemote}
          onClick={() => void handleCheckRemote()}
        >
          {checkingRemote
            ? t('settings.plugins.checkingRemote')
            : t('settings.plugins.checkRemote')}
        </Button>
      </Row>

      {items.map((item) => {
        const Icon = pluginIconOf(item.icon);
        const pref: PluginPref = {
          ...DEFAULT_PREF,
          ...item.pref,
          ...(settings.plugins?.items?.[item.id] ?? {}),
        };
        const progress = progressMap[item.id];
        const isDownloading =
          item.downloading ||
          (!!progress && progress.stage !== 'done' && progress.stage !== 'error');
        const busy = busyId === item.id || isDownloading;
        const displayName = t(`settings.plugins.items.${item.id}.name`, { defaultValue: item.name });
        const displayDesc = t(`settings.plugins.items.${item.id}.desc`, {
          defaultValue: item.description,
        });

        const memoryValue =
          item.running && item.memoryBytes !== null
            ? `${formatBytes(item.memoryBytes)} · ${t('settings.plugins.spec.liveRam')}`
            : item.memoryFootprint;

        const versionValue =
          item.updateAvailable && item.latestVersion
            ? `v${item.version} → v${item.latestVersion}`
            : `v${item.version}`;

        const sizeValue = item.installed && item.sizeBytes > 0
          ? formatBytes(item.sizeBytes)
          : item.downloadSizeBytes > 0
            ? `${formatBytes(item.downloadSizeBytes)} (${t('settings.plugins.spec.package')})`
            : '—';

        return (
          <div key={item.id} className="set-row set-row--stack plugin-card">
            <div className="plugin-card__head">
              <span
                className="plugin-card__icon"
                style={{ '--plugin-accent': item.accent } as React.CSSProperties}
              >
                <Icon size={18} strokeWidth={2} />
              </span>

              <div className="plugin-card__meta">
                <div className="plugin-card__title-row">
                  <span className="plugin-card__name">{displayName}</span>
                  {item.updateAvailable && item.latestVersion && (
                    <span className="plugin-card__badge is-update cn-numeric">
                      {t('settings.plugins.updateTag', { version: item.latestVersion })}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="plugin-card__repo"
                  title={item.repoUrl}
                  onClick={() => void system.openUrl(item.repoUrl).catch(notify.error)}
                >
                  <span className="cn-mono">{item.repo}</span>
                  <ExternalLink size={11} strokeWidth={2} />
                </button>
              </div>

              <span
                className={`plugin-status ${
                  item.running ? 'is-running' : item.installed ? 'is-ready' : 'is-empty'
                }`}
              >
                <span className="plugin-status__dot" aria-hidden="true" />
                {item.running
                  ? t('settings.plugins.status.running')
                  : item.installed
                    ? t('settings.plugins.status.ready')
                    : t('settings.plugins.status.notInstalled')}
              </span>
            </div>

            {displayDesc && <p className="plugin-card__desc">{displayDesc}</p>}

            {/* 插件商店规格卡片：版本 · 内存占用 · 技术栈 · 体积 */}
            <div className="plugin-specs">
              <div className="plugin-spec">
                <span className="plugin-spec__label">
                  <Tag size={12} strokeWidth={1.8} />
                  {t('settings.plugins.spec.version')}
                </span>
                <span className="plugin-spec__value cn-numeric">{versionValue}</span>
              </div>
              <div className={`plugin-spec${item.running && item.memoryBytes !== null ? ' is-live' : ''}`}>
                <span className="plugin-spec__label">
                  <Cpu size={12} strokeWidth={1.8} />
                  {t('settings.plugins.spec.memory')}
                </span>
                <span className="plugin-spec__value cn-numeric">{memoryValue}</span>
              </div>
              <div className="plugin-spec">
                <span className="plugin-spec__label">
                  <Layers size={12} strokeWidth={1.8} />
                  {t('settings.plugins.spec.techStack')}
                </span>
                <span className="plugin-spec__value">{item.techStack}</span>
              </div>
              <div className="plugin-spec">
                <span className="plugin-spec__label">
                  <HardDrive size={12} strokeWidth={1.8} />
                  {item.installed
                    ? t('settings.plugins.spec.diskSize')
                    : t('settings.plugins.spec.downloadSize')}
                </span>
                <span className="plugin-spec__value cn-numeric">{sizeValue}</span>
              </div>
            </div>

            {progress && progress.stage !== 'done' && (
              <div className={`plugin-progress${progress.stage === 'error' ? ' is-error' : ''}`}>
                <div className="plugin-progress__head">
                  <span>{t(`settings.plugins.stage.${progress.stage}`)}</span>
                  {progress.stage === 'downloading' && (
                    <span className="cn-numeric">
                      {progress.total
                        ? `${formatBytes(progress.downloaded)} / ${formatBytes(progress.total)} (${Math.round((progress.progress ?? 0) * 100)}%)`
                        : formatBytes(progress.downloaded)}
                    </span>
                  )}
                </div>
                {progress.stage === 'error' ? (
                  progress.error && <div className="plugin-progress__err">{progress.error}</div>
                ) : (
                  <div className="plugin-progress__track">
                    <div
                      className={`plugin-progress__fill${progress.progress === null ? ' is-indeterminate' : ''}`}
                      style={
                        progress.progress !== null
                          ? { width: `${Math.max(4, Math.round(progress.progress * 100))}%` }
                          : undefined
                      }
                    />
                  </div>
                )}
              </div>
            )}

            {item.installed && item.exePath && (
              <div className="plugin-card__path" title={item.exePath}>
                <span className="plugin-card__mode">
                  {item.installMode === 'linked'
                    ? t('settings.plugins.mode.linked')
                    : t('settings.plugins.mode.managed')}
                </span>
                <code className="cn-mono cn-truncate">{item.exePath}</code>
              </div>
            )}

            <div className="plugin-card__actions">
              {item.installed ? (
                <>
                  <Button
                    variant="primary"
                    size="sm"
                    icon={item.running ? ExternalLink : Play}
                    disabled={busy}
                    onClick={() => handleLaunch(item)}
                  >
                    {item.running ? t('settings.plugins.focus') : t('settings.plugins.launch')}
                  </Button>
                  {item.updateAvailable && item.latestVersion && (
                    <Button
                      variant="primary"
                      size="sm"
                      icon={ArrowUpCircle}
                      disabled={busy}
                      onClick={() => handleDownloadInstall(item)}
                    >
                      {t('settings.plugins.updateNow', { version: item.latestVersion })}
                    </Button>
                  )}
                  {item.running && (
                    <Button
                      size="sm"
                      icon={Square}
                      disabled={busy}
                      onClick={() => handleStop(item)}
                    >
                      {t('settings.plugins.stop')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    icon={FolderOpen}
                    disabled={busy}
                    onClick={() => void pluginIpc.openFolder(item.id).catch(notify.error)}
                  >
                    {t('settings.plugins.openFolder')}
                  </Button>
                  {!item.updateAvailable && item.hasDownload && item.installMode === 'managed' && (
                    <Button
                      size="sm"
                      icon={Download}
                      disabled={busy}
                      onClick={() => handleDownloadInstall(item)}
                    >
                      {t('settings.plugins.reinstallGithub')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    icon={item.installMode === 'linked' ? Unlink : Trash2}
                    disabled={busy}
                    onClick={() => void handleUninstall(item)}
                  >
                    {item.installMode === 'linked'
                      ? t('settings.plugins.unlink')
                      : t('settings.plugins.uninstall')}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    variant="primary"
                    size="sm"
                    icon={Download}
                    disabled={busy}
                    onClick={() => handleDownloadInstall(item)}
                  >
                    {isDownloading
                      ? t('settings.plugins.downloadingBtn')
                      : t('settings.plugins.installGithub')}
                  </Button>
                  <Button
                    size="sm"
                    icon={FolderInput}
                    disabled={busy}
                    onClick={() => handlePickImport(item)}
                  >
                    {t('settings.plugins.importExe')}
                  </Button>
                  <Button
                    size="sm"
                    icon={Link2}
                    disabled={busy}
                    onClick={() => handlePickLink(item)}
                  >
                    {t('settings.plugins.linkExisting')}
                  </Button>
                </>
              )}
            </div>

            {item.installed && (
              <div className="plugin-card__prefs">
                <div className="plugin-card__pref-row">
                  <div>
                    <div className="plugin-card__pref-title">{t('settings.plugins.showInSidebar')}</div>
                    <div className="plugin-card__pref-desc">{t('settings.plugins.showInSidebarDesc')}</div>
                  </div>
                  <Switch
                    checked={pref.showInSidebar}
                    onChange={(v) => updatePref(item.id, (p) => void (p.showInSidebar = v))}
                    label={t('settings.plugins.showInSidebar')}
                  />
                </div>
                <div className="plugin-card__pref-row">
                  <div>
                    <div className="plugin-card__pref-title">{t('settings.plugins.autoStart')}</div>
                    <div className="plugin-card__pref-desc">{t('settings.plugins.autoStartDesc')}</div>
                  </div>
                  <Switch
                    checked={pref.autoStart}
                    onChange={(v) => updatePref(item.id, (p) => void (p.autoStart = v))}
                    label={t('settings.plugins.autoStart')}
                  />
                </div>
                <div className="plugin-card__pref-row">
                  <div>
                    <div className="plugin-card__pref-title">{t('settings.plugins.stopOnExit')}</div>
                    <div className="plugin-card__pref-desc">{t('settings.plugins.stopOnExitDesc')}</div>
                  </div>
                  <Switch
                    checked={pref.stopOnExit}
                    onChange={(v) => updatePref(item.id, (p) => void (p.stopOnExit = v))}
                    label={t('settings.plugins.stopOnExit')}
                  />
                </div>
              </div>
            )}
          </div>
        );
      })}
    </Group>
  );
}
