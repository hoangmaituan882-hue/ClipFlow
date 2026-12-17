// 「应用」视图（支持 ScreenMemo 风格列表视图 × 卡片墙视图无缝切换）：
// - 顶栏标题 + 全量统计摘要（应用数 · 总帧数 · 总占用 · 今日有记录数） + 内联筛选框 + 列表/卡片切换
// - 列表视图：可排序列头（应用 / 帧数含比例条 / 占用 / 最近 / 近 30 天微柱图 / 最近画面缩略图 + 推入详情）
// - 卡片墙视图：分期筛选、今日/7日/30日时长与内联分期下拉

import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  Camera,
  ChevronRight,
  ExternalLink,
  EyeOff,
  Search,
  SlidersHorizontal,
  Tag,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { assetUrl, srThumbUrl } from '@/lib/platform';
import type { AppCardSummary, ScreenStage } from '@/lib/types';
import { Select } from '@/ui/controls';
import { ContextMenu, type MenuItemSpec, notify } from '@/ui/overlays';

import {
  fallbackColorForName,
  formatClock,
  formatDuration,
  formatRelativeAgo,
  stageColorVar,
  stageSoftVar,
  todayDayKey,
} from '../format';
import { ScreenTimeSegmented } from '../ScreenTimeSegmented';
import { fmtCount, fmtSize } from '../storage/storageModel';
import { useScreenTime } from '../useScreenTimeState';

type StageFilter = 'all' | 'flow' | 'create' | 'browse' | 'distract';
type GridSortMode = 'today' | 'month' | 'frames';
type ListSortKey = 'name' | 'frames' | 'bytes' | 'recent';
type SortDir = 'asc' | 'desc';

const STAGE_FILTERS: StageFilter[] = ['all', 'flow', 'create', 'browse', 'distract'];

/** 应用墙按所选日返回准确日期文案（历史日不再误标「今日」，B10 / P3-03）。 */
export function formatAppsSelectedDayLabel(dayKey: string, todayKey: string, isZh: boolean): string {
  if (dayKey === todayKey) return isZh ? '今日' : 'Today';
  return isZh ? `当日 (${dayKey.slice(5)})` : dayKey.slice(5);
}

export function AppsWallTab({
  onSelectApp,
}: {
  onSelectApp: (appId: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();

  const viewMode = st.appsView;
  const [localQuery, setLocalQuery] = useState('');
  const [stageFilter, setStageFilter] = useState<StageFilter>('all');
  const [gridSortMode, setGridSortMode] = useState<GridSortMode>('today');
  const [listSortKey, setListSortKey] = useState<ListSortKey>('recent');
  const [listSortDir, setListSortDir] = useState<SortDir>('desc');

  const { data: apps = [] } = useQuery({
    queryKey: ['sr-apps', st.dayKey],
    queryFn: () => screenRecord.appsSummary(st.dayKey),
    placeholderData: keepPreviousData,
  });

  const buildAppMenu = (item: AppCardSummary): MenuItemSpec[] => {
    const stages: Exclude<ScreenStage, 'away'>[] = ['flow', 'create', 'browse', 'distract'];
    const isTrackOnly = item.app.privacyMode === 'track_only';
    return [
      {
        label: isZh ? '查看应用详情' : 'View App Details',
        icon: ExternalLink,
        onSelect: () => onSelectApp(item.app.id),
      },
      {
        label: isZh ? '更改默认分类' : 'Default Category',
        icon: Tag,
        submenu: stages.map((sg) => ({
          label: t(`screenTime.stages.${sg}`),
          selected: item.app.defaultStage === sg,
          onSelect: () => {
            void screenRecord
              .updateApp({ appId: item.app.id, defaultStage: sg })
              .then(() => {
                void qc.invalidateQueries({ queryKey: ['sr-apps'] });
                void qc.invalidateQueries({ queryKey: ['sr-day'] });
                void qc.invalidateQueries({ queryKey: ['sr-sidebar'] });
                void qc.invalidateQueries({ queryKey: ['sr-pulse-categories'] });
                notify.success(isZh ? `已更新「${item.app.displayName}」分类` : `Updated ${item.app.displayName}`);
              })
              .catch(notify.error);
          },
        })),
      },
      { separator: true },
      {
        label: isTrackOnly
          ? isZh
            ? '恢复视觉抓帧'
            : 'Resume Visual Capture'
          : isZh
            ? '设为仅计时不截屏'
            : 'Track Time Only (No Capture)',
        icon: isTrackOnly ? Camera : EyeOff,
        onSelect: () => {
          void screenRecord
            .updateApp({ appId: item.app.id, privacyMode: isTrackOnly ? 'capture' : 'track_only' })
            .then(() => {
              void qc.invalidateQueries({ queryKey: ['sr-apps'] });
              void qc.invalidateQueries({ queryKey: ['sr-app-detail', item.app.id] });
              void qc.invalidateQueries({ queryKey: ['sr-sidebar'] });
              notify.success(
                isTrackOnly
                  ? isZh
                    ? `已恢复「${item.app.displayName}」视觉抓帧`
                    : `Resumed capture for ${item.app.displayName}`
                  : isZh
                    ? `已对「${item.app.displayName}」关闭视觉抓帧`
                    : `Disabled capture for ${item.app.displayName}`,
              );
            })
            .catch(notify.error);
        },
      },
    ];
  };

  const handleToggleListSort = (key: ListSortKey) => {
    if (listSortKey === key) {
      setListSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setListSortKey(key);
      setListSortDir(key === 'name' ? 'asc' : 'desc');
    }
  };

  const todayKey = todayDayKey();
  const isViewingToday = st.dayKey === todayKey;
  const selectedDayShort = formatAppsSelectedDayLabel(st.dayKey, todayKey, isZh);

  const gridSortOptions = useMemo<{ value: GridSortMode; label: string }[]>(
    () => [
      { value: 'today', label: isViewingToday ? (isZh ? '按今日' : 'Today') : isZh ? '按当日' : 'Selected day' },
      { value: 'month', label: isZh ? '按30日' : '30d' },
      { value: 'frames', label: isZh ? '按帧数' : 'Frames' },
    ],
    [isZh, isViewingToday],
  );

  const summary = useMemo(() => {
    let totalFrames = 0;
    let totalBytes = 0;
    let activeToday = 0;
    let maxFrames = 1;
    for (const a of apps) {
      totalFrames += a.totalFrames;
      totalBytes += a.totalBytes;
      if (a.todayMs > 0 || a.todayFrames > 0) activeToday += 1;
      if (a.totalFrames > maxFrames) maxFrames = a.totalFrames;
    }
    return {
      appCount: apps.length,
      totalFrames,
      totalBytes,
      activeToday,
      maxFrames,
    };
  }, [apps]);

  const filtered = useMemo(() => {
    const q = localQuery.trim().toLowerCase();
    const list = apps.filter((a) => {
      if (stageFilter !== 'all' && a.app.defaultStage !== stageFilter) return false;
      if (!q) return true;
      return (
        a.app.displayName.toLowerCase().includes(q) || a.app.exeKey.toLowerCase().includes(q)
      );
    });
    const dir = listSortDir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      if (viewMode === 'list') {
        if (listSortKey === 'name') {
          return a.app.displayName.localeCompare(b.app.displayName, undefined, { sensitivity: 'base' }) * dir;
        }
        if (listSortKey === 'frames') {
          return (a.totalFrames - b.totalFrames) * dir || b.lastSeenMs - a.lastSeenMs;
        }
        if (listSortKey === 'bytes') {
          return (a.totalBytes - b.totalBytes) * dir || b.totalFrames - a.totalFrames;
        }
        return (a.lastSeenMs - b.lastSeenMs) * dir || b.totalFrames - a.totalFrames;
      }
      if (gridSortMode === 'month') return b.monthMs - a.monthMs || b.todayMs - a.todayMs;
      if (gridSortMode === 'frames') return b.totalFrames - a.totalFrames || b.todayFrames - a.todayFrames;
      return b.todayMs - a.todayMs || b.monthMs - a.monthMs;
    });
  }, [apps, localQuery, stageFilter, viewMode, listSortKey, listSortDir, gridSortMode]);

  const nowMs = Date.now();

  const renderSortIcon = (key: ListSortKey) => {
    if (listSortKey !== key) return null;
    return listSortDir === 'desc' ? <ArrowDown size={11} /> : <ArrowUp size={11} />;
  };

  return (
    <div className="st-apps-page">
      {/* 顶栏：ScreenMemo 风格标题摘要 + 筛选输入框 + 列表/卡片切换 */}
      <div className="st-apps-head">
        <div className="st-apps-head__left">
          <h2 className="st-apps-title">{t('screenTime.tabs.apps')}</h2>
          <span className="st-apps-meta cn-numeric">
            {st.dayKey === todayDayKey()
              ? isZh
                ? `${fmtCount(summary.appCount)} 个应用 · ${fmtCount(summary.totalFrames)} 帧 · ${fmtSize(summary.totalBytes)} · 今天 ${fmtCount(summary.activeToday)} 个有记录`
                : `${fmtCount(summary.appCount)} apps · ${fmtCount(summary.totalFrames)} frames · ${fmtSize(summary.totalBytes)} · ${fmtCount(summary.activeToday)} active today`
              : isZh
                ? `${fmtCount(summary.appCount)} 个应用 · ${fmtCount(summary.totalFrames)} 帧 · ${fmtSize(summary.totalBytes)} · ${st.dayKey} 当日 ${fmtCount(summary.activeToday)} 个有记录`
                : `${fmtCount(summary.appCount)} apps · ${fmtCount(summary.totalFrames)} frames · ${fmtSize(summary.totalBytes)} · ${fmtCount(summary.activeToday)} active on ${st.dayKey}`}
          </span>
        </div>

        <div className="st-apps-head__right">
          <label className="st-apps-search">
            <Search size={13} className="st-apps-search__ico" />
            <input
              type="text"
              value={localQuery}
              onChange={(e) => setLocalQuery(e.target.value)}
              placeholder={isZh ? '筛选应用' : 'Filter apps'}
              aria-label={isZh ? '筛选应用' : 'Filter apps'}
            />
            {localQuery && (
              <button
                type="button"
                className="st-apps-search__clear"
                aria-label={t('common.clear')}
                onClick={() => setLocalQuery('')}
              >
                <X size={12} />
              </button>
            )}
          </label>
        </div>
      </div>

      {/* 分期筛选胶囊行（卡片模式下同时呈现排序分段器） */}
      <div className="st-apps-subbar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {STAGE_FILTERS.map((sf) => {
            const count =
              sf === 'all' ? apps.length : apps.filter((a) => a.app.defaultStage === sf).length;
            return (
              <button
                key={sf}
                type="button"
                aria-pressed={stageFilter === sf}
                className={`st-pill-btn${stageFilter === sf ? ' st-pill-btn--primary' : ''}`}
                style={{ height: 26, fontSize: 12 }}
                onClick={() => setStageFilter(sf)}
              >
                {sf !== 'all' && (
                  <span
                    className="st-legend-dot"
                    style={{ background: stageFilter === sf ? '#fff' : stageColorVar(sf) }}
                  />
                )}
                <span>{sf === 'all' ? (isZh ? '全部' : 'All') : t(`screenTime.stages.${sf}`)}</span>
                <span className="cn-numeric" style={{ opacity: 0.72, fontSize: 11 }}>
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {viewMode === 'grid' && (
          <ScreenTimeSegmented options={gridSortOptions} value={gridSortMode} onChange={setGridSortMode} />
        )}
      </div>

      {filtered.length === 0 ? (
        <section className="st-card">
          <div className="st-empty">
            <p className="st-empty__sub">
              {localQuery.trim()
                ? isZh
                  ? '没有匹配的应用'
                  : 'No matching applications'
                : t('screenTime.phaseHint.appsSub')}
            </p>
          </div>
        </section>
      ) : viewMode === 'list' ? (
        /* ── ScreenMemo 风格紧凑列表视图 ── */
        <div className="st-apps-list-wrap">
          <div className="st-apps-list-head">
            <button
              type="button"
              aria-pressed={listSortKey === 'name'}
              className={`st-apps-col-btn${listSortKey === 'name' ? ' is-active' : ''}`}
              onClick={() => handleToggleListSort('name')}
            >
              <span>{isZh ? '应用' : 'App'}</span>
              {renderSortIcon('name')}
            </button>
            <button
              type="button"
              aria-pressed={listSortKey === 'frames'}
              className={`st-apps-col-btn is-right${listSortKey === 'frames' ? ' is-active' : ''}`}
              onClick={() => handleToggleListSort('frames')}
            >
              <span>{isZh ? '帧数' : 'Frames'}</span>
              {renderSortIcon('frames')}
            </button>
            <button
              type="button"
              aria-pressed={listSortKey === 'bytes'}
              className={`st-apps-col-btn is-right st-apps-col-bytes${listSortKey === 'bytes' ? ' is-active' : ''}`}
              onClick={() => handleToggleListSort('bytes')}
            >
              <span>{isZh ? '占用' : 'Size'}</span>
              {renderSortIcon('bytes')}
            </button>
            <button
              type="button"
              aria-pressed={listSortKey === 'recent'}
              className={`st-apps-col-btn${listSortKey === 'recent' ? ' is-active' : ''}`}
              onClick={() => handleToggleListSort('recent')}
            >
              <span>{isZh ? '最近' : 'Recent'}</span>
              {renderSortIcon('recent')}
            </button>
            <span className="st-apps-col-lbl st-apps-col-spark">{isZh ? '近 30 天' : 'Last 30d'}</span>
            <span className="st-apps-col-lbl is-right">{isZh ? '最近画面' : 'Latest'}</span>
          </div>

          <ul className="st-apps-list-card">
            {filtered.map((item) => {
              const iconSrc = assetUrl(item.app.iconRelPath);
              const thumbSrc = srThumbUrl(item.latestFrameId, item.latestFrameRev, item.latestFrameRelPath);
              const framePct =
                item.totalFrames > 0
                  ? Math.max(6, Math.min(100, Math.round((item.totalFrames / summary.maxFrames) * 100)))
                  : 0;
              const maxSpark = Math.max(1, ...item.sparkline30d);
              const sparkLen = item.sparkline30d.length;
              const lastTip =
                item.lastSeenMs > 0
                  ? `${formatClock(item.lastSeenMs)} · ${selectedDayShort} ${formatDuration(item.todayMs)}`
                  : item.app.exeKey;

              return (
                <li key={item.app.id} className="st-apps-list-item">
                  <ContextMenu items={buildAppMenu(item)}>
                    <button
                      type="button"
                      className="st-apps-row"
                      onClick={() => onSelectApp(item.app.id)}
                    >
                  {/* 应用图标 + 名称 + 自定义策略角标 */}
                  <div className="st-apps-row__app">
                    <span className={`st-apps-row__ico${iconSrc ? '' : ' is-letter'}`}>
                      {iconSrc ? (
                        <img src={iconSrc} alt="" decoding="async" />
                      ) : (
                        item.app.displayName.slice(0, 1).toUpperCase()
                      )}
                    </span>
                    <span className="st-apps-row__name st-sensitive cn-truncate">
                      {item.app.displayName}
                    </span>
                    {item.app.customEnabled && (
                      <span
                        className="st-apps-row__custom"
                        data-tip={isZh ? '已启用自定义截屏策略' : 'Custom capture settings'}
                      >
                        <SlidersHorizontal size={10} />
                      </span>
                    )}
                  </div>

                  {/* 帧数 + 内联比例条 */}
                  <div className="st-apps-row__frames cn-numeric">
                    <span className="st-apps-row__fnum">{fmtCount(item.totalFrames)}</span>
                    <span className="st-apps-row__fbar" aria-hidden="true">
                      {framePct > 0 && <i style={{ width: `${framePct}%` }} />}
                    </span>
                  </div>

                  {/* 磁盘占用 */}
                  <span className="st-apps-row__bytes st-apps-col-bytes cn-numeric">
                    {item.totalBytes > 0 ? fmtSize(item.totalBytes) : '—'}
                  </span>

                  {/* 最近活跃相对时间 */}
                  <span className="st-apps-row__recent cn-numeric" data-tip={lastTip}>
                    {formatRelativeAgo(item.lastSeenMs, isZh, nowMs)}
                  </span>

                  {/* 近 30 天微柱状图（最右今日橙色高亮） */}
                  <div className="st-apps-spark30 st-apps-col-spark" aria-hidden="true">
                    {item.sparkline30d.map((v, i) => {
                      const isLatest = i === sparkLen - 1;
                      const h =
                        v > 0
                          ? Math.max(20, Math.round((Math.log1p(v) / Math.log1p(maxSpark)) * 100))
                          : 0;
                      return (
                        <span
                          key={i}
                          className={`st-apps-spark30__bar${isLatest ? ' is-today' : ''}${v > 0 ? ' is-active' : ''}`}
                          style={{ height: h > 0 ? `${h}%` : '0%' }}
                        />
                      );
                    })}
                  </div>

                  {/* 最近画面缩略图 + 右箭头 */}
                  <div className="st-apps-row__latest">
                    {thumbSrc ? (
                      <span className="st-apps-row__thumb">
                        <img src={thumbSrc} alt="" loading="lazy" decoding="async" className="st-sensitive" />
                      </span>
                    ) : (
                      <span className="st-apps-row__thumb is-empty" aria-hidden="true" />
                    )}
                    <ChevronRight size={14} className="st-apps-row__chev" aria-hidden="true" />
                  </div>
                    </button>
                  </ContextMenu>
                </li>
              );
            })}
          </ul>
        </div>
      ) : (
        /* ── 原有卡片墙视图 ── */
        <section className="st-card">
          <div className="st-apps-grid">
            {filtered.map((item) => {
              const iconSrc = assetUrl(item.app.iconRelPath);
              const color = item.app.dominantColor || fallbackColorForName(item.app.displayName);
              const maxSpark = Math.max(1, ...item.sparkline30d);
              const sparkLen = item.sparkline30d.length;
              return (
                <ContextMenu key={item.app.id} items={buildAppMenu(item)}>
                  <article
                    role="button"
                    tabIndex={0}
                    className="st-card st-app-card"
                    style={{ padding: 14, gap: 10, background: 'var(--st-card-subtle)', cursor: 'pointer' }}
                    onClick={() => onSelectApp(item.app.id)}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      onSelectApp(item.app.id);
                    } else if (e.key === ' ') {
                      e.preventDefault();
                    }
                  }}
                  onKeyUp={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === ' ') onSelectApp(item.app.id);
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                    <div
                      className="st-app-icon"
                      style={{ width: 34, height: 34, background: iconSrc ? 'transparent' : color }}
                    >
                      {iconSrc ? (
                        <img src={iconSrc} alt="" decoding="async" />
                      ) : (
                        item.app.displayName.slice(0, 1).toUpperCase()
                      )}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                        <span className="st-app-name st-sensitive cn-truncate" style={{ fontWeight: 600 }}>
                          {item.app.displayName}
                        </span>
                        {item.app.customEnabled && (
                          <span
                            className="st-stage-chip"
                            style={{
                              height: 17,
                              padding: '0 5px',
                              fontSize: 10,
                              background: stageSoftVar('flow'),
                              color: 'var(--st-flow)',
                            }}
                            data-tip={isZh ? '已启用自定义截图设置' : 'Custom capture settings'}
                          >
                            <SlidersHorizontal size={9} />
                            <span>{isZh ? '自定义' : 'Custom'}</span>
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--st-ink-3)' }} className="cn-numeric cn-truncate">
                        {item.peakWindow ? `${isZh ? '多在' : 'Peak'} ${item.peakWindow}` : item.app.exeKey}
                      </div>
                    </div>
                    <Select
                      size="xs"
                      ariaLabel={isZh ? `${item.app.displayName} 默认分期` : `${item.app.displayName} default category`}
                      style={{ height: 25, minWidth: 66 }}
                      value={item.app.defaultStage}
                      onTriggerClick={(e) => e.stopPropagation()}
                      onChange={(v) => {
                        void screenRecord
                          .updateApp({ appId: item.app.id, defaultStage: v as ScreenStage })
                          .then(() => qc.invalidateQueries({ queryKey: ['sr-apps'] }))
                          .catch(notify.error);
                      }}
                      options={[
                        { value: 'flow', label: t('screenTime.stages.flow') },
                        { value: 'create', label: t('screenTime.stages.create') },
                        { value: 'browse', label: t('screenTime.stages.browse') },
                        { value: 'distract', label: t('screenTime.stages.distract') },
                      ]}
                    />
                    <ChevronRight size={14} style={{ flex: 'none', color: 'var(--st-ink-3)' }} />
                  </div>

                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(3, 1fr)',
                      gap: 6,
                      fontSize: 11.5,
                    }}
                  >
                    <div>
                      <div style={{ color: 'var(--st-ink-3)', fontSize: 10.5 }}>
                        {isViewingToday ? t('time.today') : selectedDayShort}
                      </div>
                      <strong className="cn-numeric">{formatDuration(item.todayMs)}</strong>
                    </div>
                    <div>
                      <div style={{ color: 'var(--st-ink-3)', fontSize: 10.5 }}>
                        {isZh ? '近 7 天' : '7d'}
                      </div>
                      <strong className="cn-numeric">{formatDuration(item.weekMs)}</strong>
                    </div>
                    <div>
                      <div style={{ color: 'var(--st-ink-3)', fontSize: 10.5 }}>
                        {isZh ? '近 30 天' : '30d'}
                      </div>
                      <strong className="cn-numeric">{formatDuration(item.monthMs)}</strong>
                    </div>
                  </div>

                  {/* 30 日对数热力微条（最右今日高亮） + 帧数/占用底行 */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <div className="st-sparkline" aria-hidden="true">
                      {item.sparkline30d.map((v, i) => {
                        const isLatest = i === sparkLen - 1;
                        const h =
                          v > 0 ? Math.max(18, Math.round((Math.log1p(v) / Math.log1p(maxSpark)) * 100)) : 8;
                        return (
                          <span
                            key={i}
                            className="st-spark-bar"
                            style={{
                              height: `${h}%`,
                              background: v > 0 ? stageColorVar(item.app.defaultStage) : 'var(--st-hover)',
                              opacity: v > 0 ? (isLatest ? 1 : 0.72) : 0.4,
                            }}
                          />
                        );
                      })}
                    </div>
                    <div
                      style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: 'var(--st-ink-3)' }}
                      className="cn-numeric"
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                        <Camera size={10} />
                        {fmtCount(item.totalFrames)} {isZh ? '帧' : 'frames'}
                        {item.totalBytes > 0 ? ` · ${fmtSize(item.totalBytes)}` : ''}
                      </span>
                      <span>
                        {isZh ? `${item.activeDays30} 活跃日` : `${item.activeDays30} active d`}
                      </span>
                    </div>
                  </div>
                  </article>
                </ContextMenu>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
