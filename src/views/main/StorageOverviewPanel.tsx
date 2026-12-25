// 设置页「存储」总览面板（macOS 系统设置 · 通用 · 储存空间 HIG 风格）

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderOpen, RefreshCw, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatBytes } from '@/lib/format';
import { system } from '@/lib/ipc/system';
import { useSettingsStore } from '@/lib/settings';
import type {
  AppInfo, DataDirInspect, Settings, StorageBreakdown,
  StorageCategoryId, StorageCategoryItem, StorageFolderKey, StorageTarget,
} from '@/lib/types';
import { Button, Collapsible, IconButton, Select, Switch } from '@/ui/controls';
import { confirmDialog, notify } from '@/ui/host';

import { DataMoveDialog } from './DataMoveDialog';
import { Group, Row } from './settingsParts';

const CLEAN_TARGETS: StorageTarget[] = ['clipboard', 'screenshots', 'ocr', 'logs'];
const AUTO_DAYS = ['0', '7', '15', '30', '90'] as const;
const PALETTE = ['var(--sto-c1)', 'var(--sto-c2)', 'var(--sto-c3)', 'var(--sto-c4)', 'var(--sto-c5)'] as const;
const NEUTRAL = 'var(--sto-other)';
const OTHER_HOVER_KEY = '__other__' as const;

type HoverKey = StorageCategoryId | typeof OTHER_HOVER_KEY;

interface BarSegment {
  key: string;
  hoverKey: HoverKey;
  isOther: boolean;
  label: string;
  bytes: number;
  pct: number;
  color: string;
}

type TFn = (key: string, opts?: Record<string, unknown>) => string;

function formatCount(cat: StorageCategoryItem, t: TFn): string | null {
  if (cat.countKind === 'none') return null;
  return t(`settings.storage.count.${cat.countKind}`, { count: cat.count.toLocaleString() });
}

function buildSegments(categories: StorageCategoryItem[], totalBytes: number, t: TFn) {
  const colorMap = new Map<StorageCategoryId, string>();
  const nonZero = categories.filter((c) => c.bytes > 0);
  const primary = nonZero.filter((c) => c.id !== 'other');
  const otherCat = nonZero.find((c) => c.id === 'other');
  const list: BarSegment[] = [];

  for (let i = 0; i < Math.min(primary.length, PALETTE.length); i++) {
    const cat = primary[i]!;
    const color = PALETTE[i]!;
    colorMap.set(cat.id, color);
    list.push({
      key: cat.id,
      hoverKey: cat.id,
      isOther: false,
      label: t(`settings.storage.category.${cat.id}`),
      bytes: cat.bytes,
      pct: 0,
      color,
    });
  }

  const overflow = primary.slice(PALETTE.length).reduce((s, c) => s + c.bytes, 0) + (otherCat?.bytes ?? 0);
  if (overflow > 0) {
    list.push({
      key: 'other',
      hoverKey: OTHER_HOVER_KEY,
      isOther: true,
      label: t('settings.storage.category.other'),
      bytes: overflow,
      pct: 0,
      color: NEUTRAL,
    });
  }

  const denom = Math.max(totalBytes, list.reduce((s, seg) => s + seg.bytes, 0), 1);
  for (const seg of list) seg.pct = (seg.bytes / denom) * 100;
  return { segments: list, colorMap, denom };
}

export function StorageOverviewPanel({
  settings,
  set,
  infoData,
}: {
  settings: Settings;
  set: (mutate: (d: Settings) => void) => void;
  infoData?: AppInfo;
}) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();

  const [hoveredCat, setHoveredCat] = useState<HoverKey | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [moveState, setMoveState] = useState<{ inspect: DataDirInspect; pickedDir: string | null } | null>(null);

  const breakdown = useQuery<StorageBreakdown>({
    queryKey: ['storage-breakdown'],
    queryFn: system.storageBreakdown,
    placeholderData: (prev) => prev,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const data = breakdown.data;
  const categories = useMemo(() => data?.categories ?? [], [data]);
  const auto = settings.storage ?? { autoCleanDays: 0, autoCleanTargets: [] };

  const { segments, colorMap, denom } = useMemo(
    () => buildSegments(categories, data?.totalBytes ?? 0, t),
    [categories, data?.totalBytes, t],
  );

  const cleanableEmpty = useMemo(
    () => !categories.some((c) => c.cleanable && c.cleanTarget && (c.bytes > 0 || c.count > 0)),
    [categories],
  );

  const hoveredInBar = hoveredCat !== null && segments.some((s) => s.hoverKey === hoveredCat);

  const handleManualRefresh = async () => {
    setBusyKey('refresh');
    try {
      const res = await breakdown.refetch();
      if (res.error) notify.error(res.error);
    } catch (err) {
      notify.error(err);
    } finally {
      setBusyKey(null);
    }
  };

  const handleClean = (targets: StorageTarget[], key: string) => {
    const listSep = i18n.language.startsWith('en') ? ', ' : '、';
    const names = targets.map((k) => t(`settings.storage.target.${k}`)).join(listSep);
    void confirmDialog({
      title: t('settings.storage.cleanTitle', { names }),
      body: t('settings.storage.cleanBody'),
      confirmLabel: t('settings.storage.cleanConfirm'),
      danger: true,
    }).then((ok) => {
      if (!ok) return;
      setBusyKey(key);
      system
        .storageClean(targets)
        .then((r) => notify.success(t('settings.storage.cleaned', { size: formatBytes(r.freedBytes) })))
        .catch(notify.error)
        .finally(() => {
          setBusyKey(null);
          void qc.invalidateQueries({ queryKey: ['storage-breakdown'] });
          void qc.invalidateQueries({ queryKey: ['app-info'] });
        });
    });
  };

  const handlePickDataDir = async (toDefault: boolean) => {
    if (busyKey !== null) return;
    setBusyKey(toDefault ? 'inspect:default' : 'inspect:pick');
    try {
      let pickedDir: string | null = null;
      if (!toDefault) {
        pickedDir = await system.pickDirectory();
        if (!pickedDir) return;
      }
      const inspect = await system.inspectDataDir(pickedDir);
      if (inspect.error) {
        notify.error(inspect.error);
        return;
      }
      if (inspect.existingNonEmpty && !inspect.existingClipflowData) {
        notify.error(t('settings.storage.nonEmptyError'));
        return;
      }
      setMoveState({ inspect, pickedDir });
    } catch (err) {
      notify.error(err);
    } finally {
      setBusyKey(null);
    }
  };

  const dataDir = data?.dataDir ?? infoData?.dataDir ?? '';
  const defaultDataDir = data?.defaultDataDir ?? infoData?.defaultDataDir ?? '';
  const relocateError = data?.relocateError ?? infoData?.relocateError ?? null;
  const totalBytes = data?.totalBytes ?? infoData?.dataBytes ?? null;
  const isPortable = Boolean(data?.isPortable);
  const canMoveBack = Boolean(dataDir && defaultDataDir && dataDir !== defaultDataDir);
  const sectionLabel = t('settings.section.storage');

  return (
    <>
      <Group id="storage" title={sectionLabel}>
        <div className="sto-overview" onMouseLeave={() => setHoveredCat(null)}>
          <div className="sto-hero">
            <div className="sto-hero__total">
              <span className="sto-hero__value cn-numeric">{totalBytes != null ? formatBytes(totalBytes) : '—'}</span>
              {data?.diskFreeBytes != null && (
                <span className="sto-hero__free cn-numeric">
                  {t('settings.storage.diskFree', { size: formatBytes(data.diskFreeBytes) })}
                </span>
              )}
            </div>
            <div className="sto-hero__actions">
              <Button
                size="sm"
                variant="secondary"
                icon={Trash2}
                loading={busyKey === 'clean:all'}
                disabled={busyKey !== null || cleanableEmpty}
                onClick={() => handleClean(CLEAN_TARGETS, 'clean:all')}
              >
                {t('settings.storage.cleanAll')}
              </Button>
              <IconButton
                icon={RefreshCw}
                size="sm"
                label={t('settings.storage.refresh')}
                className={busyKey === 'refresh' ? 'sto-refresh-btn is-spinning' : 'sto-refresh-btn'}
                disabled={busyKey !== null}
                onClick={() => void handleManualRefresh()}
              />
            </div>
          </div>

          {breakdown.isError && !data ? (
            <div className="sto-overview__error" role="status">{t('settings.storage.loadError')}</div>
          ) : (
            <div className="sto-bar-wrap">
              <div
                className="sto-bar"
                role={segments.length > 0 ? 'group' : undefined}
                aria-label={segments.length > 0 ? segments.map((s) => `${s.label} ${formatBytes(s.bytes)}`).join(', ') : undefined}
              >
                {segments.map((seg) => {
                  const pct = (seg.bytes / denom) * 100;
                  const dimmed = hoveredInBar && seg.hoverKey !== hoveredCat;
                  const highlighted = hoveredInBar && seg.hoverKey === hoveredCat;
                  const tip = `${seg.label} · ${formatBytes(seg.bytes)} (${pct >= 1 ? `${Math.round(pct)}%` : '<1%'})`;
                  return (
                    <button
                      key={seg.key}
                      type="button"
                      className={seg.isOther ? 'sto-bar__seg is-other' : 'sto-bar__seg'}
                      style={{ width: `${pct}%`, background: seg.color }}
                      data-dim={dimmed || undefined}
                      data-active={highlighted || undefined}
                      data-tip={tip}
                      data-tip-side="top"
                      aria-label={tip}
                      onMouseEnter={() => setHoveredCat(seg.hoverKey)}
                      onMouseLeave={() => setHoveredCat(null)}
                      onFocus={() => setHoveredCat(seg.hoverKey)}
                      onBlur={() => setHoveredCat(null)}
                    />
                  );
                })}
              </div>
              {segments.length > 0 && (
                <div className="sto-legend">
                  {segments.map((seg) => (
                    <span
                      key={seg.key}
                      className="sto-legend__item"
                      data-dim={(hoveredInBar && seg.hoverKey !== hoveredCat) || undefined}
                      onMouseEnter={() => setHoveredCat(seg.hoverKey)}
                      onMouseLeave={() => setHoveredCat(null)}
                    >
                      <span className="sto-legend__swatch" style={{ background: seg.color }} aria-hidden />
                      <span className="sto-legend__name">{seg.label}</span>
                      <span className="sto-legend__val cn-numeric">
                        {formatBytes(seg.bytes)} · {seg.pct >= 1 ? `${Math.round(seg.pct)}%` : '<1%'}
                      </span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <Row
          title={t('settings.storage.dataDir')}
          desc={
            <>
              <span className="cn-selectable">{dataDir}</span>
              {relocateError && (
                <span className="set-row__error"> · {t('settings.storage.moveFailed', { reason: relocateError })}</span>
              )}
              {isPortable && <span className="sto-portable-note"> · {t('settings.storage.portableNote')}</span>}
            </>
          }
        >
          <Button size="sm" icon={FolderOpen} onClick={() => void system.openFolder('data').catch(notify.error)}>
            {t('common.open')}
          </Button>
          <Button size="sm" loading={busyKey === 'inspect:pick'} disabled={busyKey !== null} onClick={() => void handlePickDataDir(false)}>
            {t('settings.storage.move')}
          </Button>
          {canMoveBack && (
            <Button
              size="sm"
              variant="ghost"
              loading={busyKey === 'inspect:default'}
              disabled={busyKey !== null}
              onClick={() => void handlePickDataDir(true)}
            >
              {t('settings.storage.moveBack')}
            </Button>
          )}
        </Row>
      </Group>

      {categories.length > 0 && (
        <Group id="storage-breakdown" title={t('settings.storage.breakdownTitle')} cardClassName="sto-cat-list">
          {categories.map((cat) => {
            const dotColor = colorMap.get(cat.id) ?? NEUTRAL;
            const rowHoverKey: HoverKey = colorMap.has(cat.id)
              ? cat.id
              : cat.bytes > 0
                ? OTHER_HOVER_KEY
                : cat.id;
            const countText = formatCount(cat, t);
            const target = cat.cleanTarget;
            const cleanDisabled = busyKey !== null || (cat.bytes === 0 && cat.count === 0);
            return (
              <div
                key={cat.id}
                className="sto-cat-row"
                data-highlight={hoveredCat === rowHoverKey || undefined}
                onMouseEnter={() => setHoveredCat(rowHoverKey)}
                onMouseLeave={() => setHoveredCat((cur) => (cur === rowHoverKey ? null : cur))}
              >
                <span className="sto-cat-row__dot" style={{ background: dotColor }} aria-hidden />
                <div className="sto-cat-row__info">
                  <div className="sto-cat-row__title">{t(`settings.storage.category.${cat.id}`)}</div>
                  {(countText || cat.externalPath) && (
                    <div className="sto-cat-row__meta">
                      {countText && <span className="cn-numeric">{countText}</span>}
                      {cat.externalPath && (
                        <span className="sto-cat-row__ext cn-selectable" title={cat.externalPath}>{cat.externalPath}</span>
                      )}
                    </div>
                  )}
                </div>
                <div className="sto-cat-row__right">
                  <span className="sto-cat-row__size cn-numeric">{formatBytes(cat.bytes)}</span>
                  {cat.cleanable && target && (
                    <button
                      type="button"
                      className="sto-action-btn"
                      disabled={cleanDisabled}
                      onClick={() => handleClean([target], `clean:${target}`)}
                    >
                      {busyKey === `clean:${target}` ? '…' : t('settings.storage.cleanOne')}
                    </button>
                  )}
                  {cat.openKey && (
                    <button
                      type="button"
                      className="sto-open-btn"
                      data-tip={t('common.open')}
                      data-tip-side="top"
                      aria-label={`${t('common.open')} ${t(`settings.storage.category.${cat.id}`)}`}
                      onClick={() => void system.openFolder(cat.openKey as StorageFolderKey).catch(notify.error)}
                    >
                      <FolderOpen size={14} strokeWidth={1.6} aria-hidden />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </Group>
      )}

      <Group id="storage-maintenance" title={t('settings.storage.maintenanceTitle')}>
        <Row title={t('settings.storage.auto')} desc={t('settings.storage.autoDesc')}>
          <Select
            value={String(auto.autoCleanDays)}
            options={AUTO_DAYS.map((v) => ({ value: v, label: t(`settings.storage.autoDays.${v}`) }))}
            onChange={(v) => set((d) => void (d.storage = { ...auto, ...d.storage, autoCleanDays: Number(v) }))}
          />
        </Row>
        <Collapsible open={auto.autoCleanDays > 0}>
          {auto.autoCleanDays > 0 && (
            <div className="set-sub">
              {CLEAN_TARGETS.map((k) => (
                <Row key={k} title={t(`settings.storage.target.${k}`)}>
                  <Switch
                    checked={auto.autoCleanTargets.includes(k)}
                    onChange={(on) =>
                      set((d) => {
                        const rest = auto.autoCleanTargets.filter((x) => x !== k);
                        d.storage = { ...auto, ...d.storage, autoCleanTargets: on ? [...rest, k] : rest };
                      })
                    }
                  />
                </Row>
              ))}
            </div>
          )}
        </Collapsible>
        <Row title={t('settings.storage.logs')} desc={t('settings.storage.logsDesc')}>
          <Button size="sm" icon={FolderOpen} onClick={() => void system.openFolder('logs').catch(notify.error)}>
            {t('common.open')}
          </Button>
        </Row>
        <Row title={t('settings.storage.reset')} desc={t('settings.storage.resetDesc')}>
          <Button
            size="sm"
            onClick={() =>
              void confirmDialog({
                title: t('settings.storage.resetTitle'),
                confirmLabel: t('settings.storage.reset'),
                danger: true,
              }).then((ok) => {
                if (!ok) return;
                system
                  .resetSettings()
                  .then((next) => {
                    useSettingsStore.setState({ settings: next });
                    void qc.invalidateQueries({ queryKey: ['storage-breakdown'] });
                    void qc.invalidateQueries({ queryKey: ['app-info'] });
                  })
                  .catch(notify.error);
              })
            }
          >
            {t('settings.storage.reset')}
          </Button>
        </Row>
      </Group>

      <DataMoveDialog open={moveState !== null} inspect={moveState?.inspect ?? null} pickedDir={moveState?.pickedDir ?? null} onClose={() => setMoveState(null)} />
    </>
  );
}
