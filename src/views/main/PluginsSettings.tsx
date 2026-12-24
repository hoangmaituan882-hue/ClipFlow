// 设置 → 插件商店（可视化伴侣插件画廊）：通过 GitHub 仓库按需拉取下载轻量伴侣插件。

import './plugin-store.css';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpCircle,
  BookOpen,
  Calendar,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FolderInput,
  FolderOpen,
  Gauge,
  Link2,
  MoreHorizontal,
  Play,
  Puzzle,
  RefreshCw,
  SlidersHorizontal,
  Square,
  Tag,
  Trash2,
  Unlink,
  type LucideIcon,
} from 'lucide-react';
import { useContext, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { formatBytes } from '@/lib/format';
import { capture, plugins as pluginIpc, system } from '@/lib/ipc';
import type { PluginDownloadProgress, PluginInfo, PluginPref, Settings } from '@/lib/types';
import { ZhHeading } from '@/lib/typography';
import { Button, Collapsible, IconButton, Segmented, Switch } from '@/ui/controls';
import { confirmDialog, DropdownMenu, notify, type MenuItemSpec } from '@/ui/overlays';
import pluginGuideMd from '../../../docs/PLUGIN_DEVELOPMENT_GUIDE.md?raw';

import { PluginVisualStage } from './PluginStorePreview';
import { sectionOf, SettingsSectionContext } from './settingsParts';

const PLUGIN_DEV_GUIDE_URL =
  'https://github.com/hoangmaituan882-hue/ClipFlow/blob/main/docs/PLUGIN_DEVELOPMENT_GUIDE.md';

const PROMPT_START_MARKER = '<!-- CLIPFLOW_PLUGIN_PROMPT_START -->';
const PROMPT_END_MARKER = '<!-- CLIPFLOW_PLUGIN_PROMPT_END -->';

function extractPluginPrompt(markdown: string): string {
  const start = markdown.indexOf(PROMPT_START_MARKER);
  const end = markdown.indexOf(PROMPT_END_MARKER);
  if (start !== -1 && end !== -1 && end > start) {
    return markdown.slice(start + PROMPT_START_MARKER.length, end).trim();
  }
  return markdown.trim();
}

const PLUGIN_ICONS: Record<string, LucideIcon> = {
  calendar: Calendar,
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

type StoreFilter = 'all' | 'installed';

export function PluginsSettingsGroup({
  settings,
  set,
}: {
  settings: Settings;
  set: (mutate: (d: Settings) => void) => void;
}) {
  const { t } = useTranslation();
  const currentSection = useContext(SettingsSectionContext);
  const qc = useQueryClient();
  const [filter, setFilter] = useState<StoreFilter>('all');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [checkingRemote, setCheckingRemote] = useState(false);
  const [progressMap, setProgressMap] = useState<Record<string, PluginDownloadProgress>>({});

  const visibleInSection = !currentSection || sectionOf('plugins') === currentSection;

  const listQuery = useQuery({
    queryKey: ['plugins-list'],
    queryFn: pluginIpc.list,
    enabled: visibleInSection,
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

  const items = useMemo(() => listQuery.data ?? [], [listQuery.data]);
  const installedCount = useMemo(() => items.filter((p) => p.installed).length, [items]);
  const runningItems = useMemo(() => items.filter((p) => p.running), [items]);
  const runningRamBytes = useMemo(
    () => runningItems.reduce((sum, p) => sum + (p.memoryBytes ?? 0), 0),
    [runningItems],
  );
  const visibleItems = useMemo(
    () => (filter === 'installed' ? items.filter((p) => p.installed) : items),
    [filter, items],
  );

  if (!visibleInSection) return null;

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

  const handleLinkDetected = (item: PluginInfo) => {
    if (!item.detectedLocalPath) return;
    const detectedPath = item.detectedLocalPath;
    void withBusy(item.id, async () => {
      await pluginIpc.linkLocal(item.id, detectedPath);
      notify.success(t('settings.plugins.linked', { name: item.name }));
    });
  };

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
      if (expandedId === item.id) setExpandedId(null);
      notify.success(
        isLinked
          ? t('settings.plugins.unlinked', { name: item.name })
          : t('settings.plugins.uninstalled', { name: item.name }),
      );
    });
  };

  const sectionName = t('settings.section.plugins');
  const showGroupTitle = !currentSection;

  return (
    <section
      className="set-group"
      id="set-plugins"
      data-section="plugins"
      data-search={`${sectionName} ${t('settings.plugins.catalogTitle')}`}
    >
      {showGroupTitle && (
        <ZhHeading as="h2" className="set-group__title">
          {sectionName}
        </ZhHeading>
      )}

      <div className="set-card pstore-canvas">
        {/* 顶部精简筛选 + 运行态汇总 + 刷新 */}
        <div className="pstore-bar">
          <div className="pstore-bar__left">
            <Segmented<StoreFilter>
              value={filter}
              onChange={setFilter}
              options={[
                {
                  value: 'all',
                  label: (
                    <span className="pstore-seg-label">
                      {t('settings.plugins.filterAll')}
                      <span className="pstore-seg-count cn-numeric">{items.length}</span>
                    </span>
                  ),
                },
                {
                  value: 'installed',
                  label: (
                    <span className="pstore-seg-label">
                      {t('settings.plugins.filterInstalled')}
                      <span className="pstore-seg-count cn-numeric">{installedCount}</span>
                    </span>
                  ),
                },
              ]}
            />

            {runningItems.length > 0 && (
              <span className="pstore-live-pill cn-numeric">
                <span className="pstore-live-pill__dot" aria-hidden="true" />
                <span>{t('settings.plugins.runningSummary', { count: runningItems.length })}</span>
                {runningRamBytes > 0 && (
                  <>
                    <span className="pstore-live-pill__sep" aria-hidden="true">
                      ·
                    </span>
                    <span>{formatBytes(runningRamBytes)}</span>
                  </>
                )}
              </span>
            )}
          </div>

          <Button
            size="sm"
            variant="secondary"
            icon={RefreshCw}
            className={checkingRemote ? 'pstore-spin' : undefined}
            disabled={checkingRemote}
            onClick={() => void handleCheckRemote()}
          >
            {checkingRemote
              ? t('settings.plugins.checkingRemote')
              : t('settings.plugins.checkRemote')}
          </Button>
        </div>

        {/* 2 列可视化插件画廊 */}
        {visibleItems.length === 0 ? (
          <div className="pstore-empty">
            <span>{t('settings.plugins.emptyInstalled')}</span>
            <Button size="sm" variant="secondary" onClick={() => setFilter('all')}>
              {t('settings.plugins.emptyInstalledAction')}
            </Button>
          </div>
        ) : (
          <div className="pstore-grid">
            {visibleItems.map((item) => {
              const Icon = pluginIconOf(item.icon);
              const pref: PluginPref = {
                ...DEFAULT_PREF,
                ...item.pref,
                ...(settings.plugins?.items?.[item.id] ?? {}),
              };
              const progress = progressMap[item.id];
              const hasProgress = !!progress && progress.stage !== 'done';
              const isDownloading =
                item.downloading ||
                (!!progress && progress.stage !== 'done' && progress.stage !== 'error');
              const busy = busyId === item.id || isDownloading;
              const expanded = item.installed && expandedId === item.id;

              const displayName = t(`settings.plugins.items.${item.id}.name`, {
                defaultValue: item.name,
              });
              const displayDesc = t(`settings.plugins.items.${item.id}.desc`, {
                defaultValue: item.description,
              });

              const versionValue =
                item.updateAvailable && item.latestVersion
                  ? `v${item.version} → ${item.latestVersion}`
                  : `v${item.version}`;

              const isLiveRam = item.running && item.memoryBytes !== null;
              const memoryValue = isLiveRam
                ? formatBytes(item.memoryBytes!)
                : item.memoryFootprint;

              const sizeValue =
                item.installed && item.sizeBytes > 0
                  ? formatBytes(item.sizeBytes)
                  : item.downloadSizeBytes > 0
                    ? formatBytes(item.downloadSizeBytes)
                    : '—';

              const menuItems: MenuItemSpec[] = item.installed
                ? [
                    {
                      label: t('settings.plugins.openFolder'),
                      icon: FolderOpen,
                      disabled: busy,
                      onSelect: () => void pluginIpc.openFolder(item.id).catch(notify.error),
                    },
                    {
                      label: t('settings.plugins.openRepo'),
                      icon: ExternalLink,
                      onSelect: () => void system.openUrl(item.repoUrl).catch(notify.error),
                    },
                    ...(item.releaseUrl
                      ? [
                          {
                            label: t('settings.plugins.releaseNotes'),
                            icon: Tag,
                            onSelect: () =>
                              void system.openUrl(item.releaseUrl!).catch(notify.error),
                          } satisfies MenuItemSpec,
                        ]
                      : []),
                    ...(!item.updateAvailable &&
                    item.hasDownload &&
                    item.installMode === 'managed'
                      ? [
                          {
                            label: t('settings.plugins.reinstallGithub'),
                            icon: Download,
                            disabled: busy,
                            onSelect: () => handleDownloadInstall(item),
                          } satisfies MenuItemSpec,
                        ]
                      : []),
                    { separator: true },
                    {
                      label:
                        item.installMode === 'linked'
                          ? t('settings.plugins.unlink')
                          : t('settings.plugins.uninstall'),
                      icon: item.installMode === 'linked' ? Unlink : Trash2,
                      danger: item.installMode !== 'linked',
                      disabled: busy,
                      onSelect: () => void handleUninstall(item),
                    },
                  ]
                : [
                    ...(item.detectedLocalPath
                      ? [
                          {
                            label: t('settings.plugins.linkDetected'),
                            icon: Link2,
                            disabled: busy,
                            onSelect: () => handleLinkDetected(item),
                          } satisfies MenuItemSpec,
                          { separator: true } satisfies MenuItemSpec,
                        ]
                      : []),
                    {
                      label: t('settings.plugins.importExe'),
                      icon: FolderInput,
                      disabled: busy,
                      onSelect: () => handlePickImport(item),
                    },
                    {
                      label: t('settings.plugins.linkExisting'),
                      icon: Link2,
                      disabled: busy,
                      onSelect: () => handlePickLink(item),
                    },
                    { separator: true },
                    {
                      label: t('settings.plugins.openRepo'),
                      icon: ExternalLink,
                      onSelect: () => void system.openUrl(item.repoUrl).catch(notify.error),
                    },
                  ];

              return (
                <article key={item.id} className="pstore-card">
                  <PluginVisualStage item={item} Icon={Icon} />

                  <div className="pstore-body">
                    <div className="pstore-head">
                      <span
                        className="pstore-icon"
                        style={{ '--plugin-accent': item.accent } as React.CSSProperties}
                      >
                        <Icon size={17} strokeWidth={2} />
                      </span>
                      <div className="pstore-head__info">
                        <div className="pstore-head__name" title={displayName}>
                          {displayName}
                        </div>
                        <button
                          type="button"
                          className="pstore-head__repo"
                          title={item.repoUrl}
                          onClick={() => void system.openUrl(item.repoUrl).catch(notify.error)}
                        >
                          {item.repo}
                        </button>
                      </div>
                    </div>

                    {displayDesc && (
                      <p className="pstore-desc" title={displayDesc}>
                        {displayDesc}
                      </p>
                    )}

                    {/* 单行紧凑 3 列指标：版本 · 内存 · 体积 */}
                    <div className="pstore-metrics">
                      <div className={`pstore-metric${item.updateAvailable ? ' is-update' : ''}`}>
                        <span className="pstore-metric__k">
                          {t('settings.plugins.spec.version')}
                        </span>
                        <span className="pstore-metric__v cn-numeric" title={versionValue}>
                          {versionValue}
                        </span>
                      </div>
                      <div className={`pstore-metric${isLiveRam ? ' is-live' : ''}`}>
                        <span className="pstore-metric__k">
                          {isLiveRam
                            ? `${t('settings.plugins.spec.memory')} · ${t('settings.plugins.spec.liveRam')}`
                            : t('settings.plugins.spec.memory')}
                        </span>
                        <span className="pstore-metric__v cn-numeric" title={memoryValue}>
                          {memoryValue}
                        </span>
                      </div>
                      <div className="pstore-metric">
                        <span className="pstore-metric__k">
                          {item.installed
                            ? t('settings.plugins.spec.diskSize')
                            : t('settings.plugins.spec.downloadSize')}
                        </span>
                        <span className="pstore-metric__v cn-numeric">{sizeValue}</span>
                      </div>
                    </div>

                    {/* 下载 / 校验进度 */}
                    <Collapsible open={hasProgress}>
                      {progress && progress.stage !== 'done' && (
                        <div
                          className={`pstore-progress${progress.stage === 'error' ? ' is-error' : ''}`}
                        >
                          <div className="pstore-progress__head">
                            <span>{t(`settings.plugins.stage.${progress.stage}`)}</span>
                            {progress.stage === 'downloading' && (
                              <span className="cn-numeric">
                                {progress.total
                                  ? `${Math.round((progress.progress ?? 0) * 100)}%`
                                  : formatBytes(progress.downloaded)}
                              </span>
                            )}
                          </div>
                          {progress.stage === 'error' ? (
                            progress.error && (
                              <div className="pstore-progress__err">{progress.error}</div>
                            )
                          ) : (
                            <div className="pstore-progress__track">
                              <div
                                className={`pstore-progress__fill${progress.progress === null ? ' is-indeterminate' : ''}`}
                                style={
                                  progress.progress !== null
                                    ? {
                                        width: `${Math.max(4, Math.round(progress.progress * 100))}%`,
                                      }
                                    : undefined
                                }
                              />
                            </div>
                          )}
                        </div>
                      )}
                    </Collapsible>

                    {/* 视觉引导操作栏：1 个主 CTA + 精简次级控制 */}
                    <div className="pstore-footer">
                      <div className="pstore-footer__primary">
                        {item.installed ? (
                          <>
                            <Button
                              variant="primary"
                              size="sm"
                              icon={item.running ? ExternalLink : Play}
                              disabled={busy}
                              onClick={() => handleLaunch(item)}
                            >
                              {item.running
                                ? t('settings.plugins.focus')
                                : t('settings.plugins.launch')}
                            </Button>
                            {item.updateAvailable && item.latestVersion && (
                              <Button
                                size="sm"
                                variant="secondary"
                                icon={ArrowUpCircle}
                                disabled={busy}
                                onClick={() => handleDownloadInstall(item)}
                              >
                                {t('settings.plugins.updateNow', {
                                  version: item.latestVersion,
                                })}
                              </Button>
                            )}
                            {item.running && (
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={Square}
                                disabled={busy}
                                onClick={() => handleStop(item)}
                              >
                                {t('settings.plugins.stop')}
                              </Button>
                            )}
                          </>
                        ) : (
                          <Button
                            variant="primary"
                            size="sm"
                            icon={Download}
                            loading={isDownloading}
                            disabled={busy}
                            onClick={() => handleDownloadInstall(item)}
                          >
                            {isDownloading
                              ? t('settings.plugins.downloadingBtn')
                              : t('settings.plugins.install')}
                          </Button>
                        )}
                      </div>

                      <div className="pstore-footer__utils">
                        {item.installed && (
                          <IconButton
                            size="sm"
                            icon={SlidersHorizontal}
                            active={expanded}
                            label={t('settings.plugins.preferences')}
                            title={t('settings.plugins.preferences')}
                            onClick={() =>
                              setExpandedId((cur) => (cur === item.id ? null : item.id))
                            }
                          />
                        )}
                        <DropdownMenu items={menuItems} align="end">
                          <IconButton
                            size="sm"
                            icon={MoreHorizontal}
                            label={t('settings.plugins.moreActions')}
                            title={t('settings.plugins.moreActions')}
                          />
                        </DropdownMenu>
                      </div>
                    </div>
                  </div>

                  {/* 内联折叠偏好抽屉：按需展开，避免常驻占据整屏空间 */}
                  <Collapsible open={expanded}>
                    <div className="pstore-drawer">
                      <div className="pstore-pref">
                        <span className="pstore-pref__label">
                          {t('settings.plugins.showInSidebar')}
                        </span>
                        <Switch
                          size="sm"
                          checked={pref.showInSidebar}
                          onChange={(v) => updatePref(item.id, (p) => void (p.showInSidebar = v))}
                          label={t('settings.plugins.showInSidebar')}
                        />
                      </div>
                      <div className="pstore-pref">
                        <span className="pstore-pref__label">
                          {t('settings.plugins.autoStart')}
                        </span>
                        <Switch
                          size="sm"
                          checked={pref.autoStart}
                          onChange={(v) => updatePref(item.id, (p) => void (p.autoStart = v))}
                          label={t('settings.plugins.autoStart')}
                        />
                      </div>
                      <div className="pstore-pref">
                        <span className="pstore-pref__label">
                          {t('settings.plugins.stopOnExit')}
                        </span>
                        <Switch
                          size="sm"
                          checked={pref.stopOnExit}
                          onChange={(v) => updatePref(item.id, (p) => void (p.stopOnExit = v))}
                          label={t('settings.plugins.stopOnExit')}
                        />
                      </div>

                      {item.exePath && (
                        <div className="pstore-path" title={item.exePath}>
                          <span className="pstore-path__mode">
                            {item.installMode === 'linked'
                              ? t('settings.plugins.mode.linked')
                              : t('settings.plugins.mode.managed')}
                          </span>
                          <code className="pstore-path__code cn-truncate">{item.exePath}</code>
                          <IconButton
                            size="sm"
                            icon={FolderOpen}
                            label={t('settings.plugins.openFolder')}
                            title={t('settings.plugins.openFolder')}
                            onClick={() => void pluginIpc.openFolder(item.id).catch(notify.error)}
                          />
                        </div>
                      )}
                    </div>
                  </Collapsible>
                </article>
              );
            })}
          </div>
        )}

        {/* 底部开发者生态紧凑入口 */}
        <div className="pstore-dev">
          <div className="pstore-dev__left">
            <span className="pstore-dev__icon" aria-hidden="true">
              <Code2 size={15} strokeWidth={1.7} />
            </span>
            <div>
              <div className="pstore-dev__title">{t('settings.plugins.devGuideTitle')}</div>
              <div className="pstore-dev__meta">Rust · GPUI / Go · MyGo · GitHub Releases</div>
            </div>
          </div>
          <div className="pstore-dev__actions">
            <Button
              size="sm"
              variant="secondary"
              icon={Copy}
              onClick={() =>
                void capture
                  .writeText(extractPluginPrompt(pluginGuideMd))
                  .then(() => notify.success(t('settings.plugins.promptCopied')), notify.error)
              }
            >
              {t('settings.plugins.copyPrompt')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={BookOpen}
              onClick={() => void system.openUrl(PLUGIN_DEV_GUIDE_URL).catch(notify.error)}
            >
              {t('settings.plugins.openDevGuide')}
            </Button>
          </div>
        </div>
      </div>

      <p className="set-note">{t('settings.plugins.note')}</p>
    </section>
  );
}
