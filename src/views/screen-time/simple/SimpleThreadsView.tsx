// 1:1 复刻 Screencap ThreadsView.swift（ThreadsView / ThreadDetailView / SearchView）。

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, MoreHorizontal, Pause, Play } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { useEvent } from '@/lib/events';
import { screenRecord } from '@/lib/ipc';
import type {
  LocalOcrBackfillStatus,
  SimpleMoment,
  SimpleSearchHit,
  SimpleSearchPayload,
  SimpleThreadDetailPayload,
  SimpleThreadsPayload,
  SimpleThreadTile,
} from '@/lib/types';
import { type NativeItem, popupMenu } from '@/ui/nativeMenu';
import { notify } from '@/ui/overlays';

import {
  categoryLabel,
  clockFraction,
  formatClockHM,
  formatFullDayHeading,
  formatSimpleDuration,
  markColor,
  SimpleShot,
  ThreadMark,
} from './simpleTheme';

const CATEGORIES = ['work', 'study', 'leisure', 'chores'] as const;
const OVERVIEW_SCOPES = [1, 7, 30, 0] as const;
const DETAIL_SCOPES = [0, 30, 7, 1] as const;

function scopeOptionLabel(days: number, isZh: boolean): string {
  if (days <= 0) return isZh ? '全部' : 'All time';
  if (days === 1) return isZh ? '当天' : 'Day';
  if (days === 7) return isZh ? '近 7 天' : '7d';
  return isZh ? `近 ${days} 天` : `${days}d`;
}

type ChronologicalRun =
  | { kind: 'shots'; moments: SimpleMoment[] }
  | { kind: 'chips'; moments: SimpleMoment[] };

/**
 * 保持单日内严格的时间倒序（最新 → 最早）：
 * 连续有截屏的时刻排成 3 列分镜网格，无截屏时刻就在其真实发生的时间位置横跨插入紧凑胶囊条，既无空白灰框也不沉底乱序。
 */
function groupMomentsChronologically(moments: SimpleMoment[]): ChronologicalRun[] {
  const runs: ChronologicalRun[] = [];
  for (const m of moments) {
    const kind: 'shots' | 'chips' = m.cover ? 'shots' : 'chips';
    const last = runs[runs.length - 1];
    if (last && last.kind === kind) {
      last.moments.push(m);
    } else {
      runs.push({ kind, moments: [m] });
    }
  }
  return runs;
}

export function SimpleThreadsView({
  data,
  dayKey,
  scopeDays,
  isDark,
  isZh,
  onChangeScopeDays,
  onOpenThread,
  onMutated,
}: {
  data: SimpleThreadsPayload;
  dayKey: string;
  scopeDays: number;
  isDark: boolean;
  isZh: boolean;
  onChangeScopeDays: (days: number) => void;
  onOpenThread: (threadKey: string) => void;
  onMutated: () => void;
}) {
  const [catFilter, setCatFilter] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<SimpleThreadTile | null>(null);
  const [renameText, setRenameText] = useState('');

  const presentCats = CATEGORIES.filter((c) => data.tiles.some((t) => t.category === c));
  const activeCat = catFilter && presentCats.some((c) => c === catFilter) ? catFilter : null;
  const visible = data.tiles.filter((t) => !activeCat || t.category === activeCat);

  // 合并或重分类导致当前筛选分类下已无主题时，自动回到「全部」避免空屏
  useEffect(() => {
    if (catFilter && !presentCats.some((c) => c === catFilter)) {
      setCatFilter(null);
    }
  }, [catFilter, presentCats]);

  const openContextMenu = async (tile: SimpleThreadTile, e: React.MouseEvent) => {
    e.preventDefault();
    const others = data.tiles.filter((o) => o.key !== tile.key).slice(0, 12);
    const items: NativeItem[] = [
      {
        label: isZh ? '重命名…' : 'Rename…',
        onSelect: () => {
          setRenaming(tile);
          setRenameText(tile.name);
        },
      },
      ...(others.length > 0
        ? [
            {
              label: isZh ? '合并到' : 'Merge into',
              submenu: others.map((o) => ({
                label: o.name,
                onSelect: () => {
                  void screenRecord
                    .simpleMergeThread(tile.key, o.key)
                    .then(() => {
                      notify.success(isZh ? `已合并到「${o.name}」` : `Merged into ${o.name}`);
                      onMutated();
                    })
                    .catch(notify.error);
                },
              })),
            } satisfies NativeItem,
          ]
        : []),
      {
        label: isZh ? '分类' : 'Category',
        submenu: CATEGORIES.map((c) => ({
          label: categoryLabel(c, isZh),
          checked: tile.category === c,
          onSelect: () => {
            void screenRecord
              .simpleSetCategory(tile.key, c)
              .then(onMutated)
              .catch(notify.error);
          },
        })),
      },
    ];
    await popupMenu(items);
  };

  const commitRename = () => {
    if (!renaming) return;
    const next = renameText.trim();
    if (!next) return;
    void screenRecord
      .simpleRenameThread(renaming.key, next)
      .then(() => {
        setRenaming(null);
        onMutated();
      })
      .catch(notify.error);
  };

  const subtitle = useMemo(() => {
    const count = data.tiles.length;
    if (scopeDays <= 0) {
      return isZh
        ? `全部历史共活跃 ${count} 个主题 · 按累计投入排序`
        : `${count} threads across all history · ranked by time`;
    }
    if (scopeDays === 1) {
      return isZh
        ? `${dayKey.slice(5)} 当天共活跃 ${count} 个主题 · 按投入时长排序`
        : `${count} threads active on ${dayKey.slice(5)} · ranked by time`;
    }
    return isZh
      ? `截至 ${dayKey.slice(5)} 的近 ${scopeDays} 天共活跃 ${count} 个主题 · 按投入时长排序`
      : `${count} threads active in the ${scopeDays} days to ${dayKey.slice(5)} · ranked by time`;
  }, [data.tiles.length, dayKey, isZh, scopeDays]);

  return (
    <div className="sc-threads">
      <h1 className="sc-threads__title">{isZh ? '主题' : 'Threads'}</h1>
      <p className="sc-threads__sub">{subtitle}</p>

      <div className="sc-threads__toolbar">
        <div className="sc-threads__filters">
          <button
            type="button"
            className={`sc-pill${activeCat === null ? ' sc-pill--prominent' : ''}`}
            onClick={() => setCatFilter(null)}
          >
            {isZh ? '全部' : 'All'}
          </button>
          {presentCats.map((cat) => (
            <button
              key={cat}
              type="button"
              className={`sc-pill${activeCat === cat ? ' sc-pill--prominent' : ''}`}
              onClick={() => setCatFilter(cat)}
            >
              {categoryLabel(cat, isZh)}
            </button>
          ))}
        </div>

        <div className="sc-range-seg" role="group" aria-label={isZh ? '统计范围' : 'Time range'}>
          {OVERVIEW_SCOPES.map((d) => (
            <button
              key={d}
              type="button"
              className="sc-range-seg__btn"
              data-active={scopeDays === d ? 'true' : 'false'}
              onClick={() => onChangeScopeDays(d)}
            >
              {scopeOptionLabel(d, isZh)}
            </button>
          ))}
        </div>
      </div>

      <div className="sc-threads__grid">
        {visible.map((tile) => {
          const color = markColor(tile.colorIndex, isDark);
          const sameDay = tile.latestDayKey === dayKey;
          const [spanS, spanE] = tile.laneSpan;
          return (
            <button
              key={tile.key}
              type="button"
              className="sc-thread-tile"
              onClick={() => onOpenThread(tile.key)}
              onContextMenu={(e) => void openContextMenu(tile, e)}
            >
              <SimpleShot
                frame={tile.cover}
                thumbWidth={760}
                useWindowCrop
                boxAspect={16 / 9}
                className="sc-thread-tile__shot"
                placeholderText={tile.name}
              />
              <div className="sc-thread-tile__head">
                <ThreadMark
                  iconRelPath={tile.iconRelPath}
                  colorIndex={tile.colorIndex}
                  name={tile.name}
                  size={22}
                  isDark={isDark}
                />
                <span className="sc-thread-tile__name">{tile.name}</span>
                <span className="sc-thread-tile__dur sc-mono">
                  {formatSimpleDuration(tile.weekMs)}
                </span>
              </div>
              <div className="sc-thread-tile__lane-row">
                {!sameDay && (
                  <span className="sc-mono" style={{ fontSize: 11, color: 'var(--sc-ink5)' }}>
                    {tile.latestDayKey.slice(5)}
                  </span>
                )}
                <div className="sc-thread-tile__lane">
                  {tile.laneSegments.map(([s, e], i) => {
                    const left = clockFraction(s, spanS, spanE) * 100;
                    const right = clockFraction(e, spanS, spanE) * 100;
                    return (
                      <span
                        key={i}
                        style={{
                          position: 'absolute',
                          left: `${left}%`,
                          width: `${Math.max(1.5, right - left)}%`,
                          top: 0,
                          bottom: 0,
                          borderRadius: 3,
                          background: color,
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            </button>
          );
        })}
      </div>

      {/* 极简重命名弹层 */}
      {renaming && (
        <div
          className="sc-modal-backdrop"
          onClick={(e) => {
            e.stopPropagation();
            setRenaming(null);
          }}
        >
          <div
            className="sc-modal-card"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setRenaming(null);
              }
            }}
          >
            <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 10 }}>
              {isZh ? '重命名主题' : 'Rename thread'}
            </div>
            <input
              autoFocus
              value={renameText}
              onChange={(e) => setRenameText(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitRename();
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setRenaming(null);
                }
              }}
              style={{
                width: '100%',
                height: 34,
                padding: '0 12px',
                borderRadius: 10,
                border: '1px solid var(--sc-hairline)',
                background: 'var(--sc-wash)',
                color: 'var(--sc-ink)',
                fontSize: 13.5,
                outline: 'none',
              }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
              <button type="button" className="sc-pill" onClick={() => setRenaming(null)}>
                {isZh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                className="sc-pill sc-pill--prominent"
                onClick={commitRename}
              >
                {isZh ? '重命名' : 'Rename'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function SimpleThreadDetailView({
  data,
  scopeDays,
  filterQuery = '',
  allThreads = [],
  hasMore,
  loadingMore,
  isDark,
  isZh,
  selectedMomentId,
  onChangeScopeDays,
  onLoadMore,
  onSelectMoment,
  onSearchGlobal,
  onMergedTo,
  onMutated,
}: {
  data: SimpleThreadDetailPayload;
  scopeDays: number;
  filterQuery?: string;
  allThreads?: { key: string; name: string }[];
  hasMore: boolean;
  loadingMore: boolean;
  isDark: boolean;
  isZh: boolean;
  selectedMomentId: number | null;
  onChangeScopeDays: (days: number) => void;
  onLoadMore: () => void;
  onSelectMoment: (dayKey: string, moment: SimpleMoment) => void;
  onSearchGlobal?: () => void;
  onMergedTo?: (targetKey: string) => void;
  onMutated?: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState('');
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;
  const hasFilter = filterQuery.trim().length > 0;

  // 触底前 320px 自动平滑续载更早的活跃日；输入筛选词时暂停自动无限拉取（改由筛选栏按钮手动触发，防空结果失控翻页）
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore || loadingMore || hasFilter || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const scrollRoot = el.closest('.sc-main');
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          onLoadMoreRef.current();
        }
      },
      { root: scrollRoot, rootMargin: '0px 0px 320px 0px' },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [hasFilter, hasMore, loadingMore, data.days.length]);

  const otherThreads = useMemo(
    () => allThreads.filter((t) => t.key !== data.key).slice(0, 20),
    [allThreads, data.key],
  );

  const openThreadMenu = async (e?: React.MouseEvent) => {
    e?.preventDefault();
    const items: NativeItem[] = [
      {
        label: isZh ? '重命名…' : 'Rename…',
        onSelect: () => {
          setRenameText(data.name);
          setRenaming(true);
        },
      },
      ...(otherThreads.length > 0
        ? [
            {
              label: isZh ? '合并到…' : 'Merge into',
              submenu: otherThreads.map((other) => ({
                label: other.name,
                onSelect: () => {
                  void screenRecord
                    .simpleMergeThread(data.key, other.key)
                    .then(() => {
                      notify.success(
                        isZh ? `已合并到「${other.name}」` : `Merged into "${other.name}"`,
                      );
                      onMergedTo?.(other.key);
                      onMutated?.();
                    })
                    .catch(notify.error);
                },
              })),
            },
          ]
        : []),
      {
        label: isZh ? '分类' : 'Category',
        submenu: CATEGORIES.map((c) => ({
          label: categoryLabel(c, isZh),
          checked: data.category === c,
          onSelect: () => {
            void screenRecord
              .simpleSetCategory(data.key, c)
              .then(() => onMutated?.())
              .catch(notify.error);
          },
        })),
      },
    ];
    await popupMenu(items);
  };

  const commitRename = () => {
    const next = renameText.trim();
    if (!next) return;
    void screenRecord
      .simpleRenameThread(data.key, next)
      .then(() => {
        setRenaming(false);
        onMutated?.();
      })
      .catch(notify.error);
  };

  const filterNeedle = filterQuery.trim().toLowerCase();
  const visibleDays = useMemo(() => {
    if (!filterNeedle) return data.days;
    const out: SimpleThreadDetailPayload['days'] = [];
    for (const group of data.days) {
      const matched = group.moments.filter((m) => {
        const haystack = [
          m.title,
          m.caption,
          m.rawTitle ?? '',
          m.appName,
          m.domain ?? '',
          group.dayKey,
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(filterNeedle);
      });
      if (matched.length > 0) {
        out.push({
          ...group,
          durationMs: matched.reduce((acc, m) => acc + m.durationMs, 0),
          moments: matched,
        });
      }
    }
    return out;
  }, [data.days, filterNeedle]);

  const matchedCount = useMemo(
    () => visibleDays.reduce((sum, g) => sum + g.moments.length, 0),
    [visibleDays],
  );
  const loadedCount = useMemo(
    () => data.days.reduce((sum, g) => sum + g.moments.length, 0),
    [data.days],
  );

  const activeDaysCount = data.activeDayCount ?? data.days.length;
  const totalMomentsCount = data.totalMomentCount ?? loadedCount;
  const oldestDayKey = data.days.length > 0 ? data.days[data.days.length - 1]!.dayKey : null;

  return (
    <div className="sc-threads">
      <div className="sc-td__head-row">
        <div
          className="sc-td__head"
          title={isZh ? '右键重命名、合并或修改分类' : 'Right-click to rename, merge or categorize'}
          onContextMenu={(e) => void openThreadMenu(e)}
        >
          <ThreadMark
            iconRelPath={data.iconRelPath}
            colorIndex={data.colorIndex}
            name={data.name}
            size={44}
            isDark={isDark}
          />
          <div style={{ minWidth: 0 }}>
            <h1 className="sc-threads__title">{data.name}</h1>
            <div className="sc-mono" style={{ fontSize: 13, color: 'var(--sc-ink4)', marginTop: 3 }}>
              {formatSimpleDuration(data.totalMs)}
              {activeDaysCount > 0 && (
                <span>
                  {' · '}
                  {isZh
                    ? `活跃 ${activeDaysCount} 天`
                    : `${activeDaysCount} ${activeDaysCount === 1 ? 'day' : 'days'}`}
                </span>
              )}
              {totalMomentsCount > 0 && (
                <span>
                  {' · '}
                  {isZh
                    ? `${totalMomentsCount} 条动态`
                    : `${totalMomentsCount} ${totalMomentsCount === 1 ? 'moment' : 'moments'}`}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="sc-td__controls">
          <div className="sc-range-seg" role="group" aria-label={isZh ? '时间范围' : 'Time range'}>
            {DETAIL_SCOPES.map((d) => (
              <button
                key={d}
                type="button"
                className="sc-range-seg__btn"
                data-active={scopeDays === d ? 'true' : 'false'}
                onClick={() => onChangeScopeDays(d)}
              >
                {scopeOptionLabel(d, isZh)}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="sc-td__more-btn"
            title={isZh ? '重命名、合并或修改分类' : 'Rename, merge or categorize'}
            aria-label={isZh ? '主题操作' : 'Thread actions'}
            onClick={(e) => void openThreadMenu(e)}
          >
            <MoreHorizontal size={15} strokeWidth={1.9} />
          </button>
        </div>
      </div>

      {filterNeedle && (
        <div className="sc-td__filter-bar">
          <span>
            {isZh
              ? `主题内筛选 “${filterQuery.trim()}” · 命中 ${matchedCount} / ${loadedCount} 条已加载动态`
              : `Filtered "${filterQuery.trim()}" · ${matchedCount} of ${loadedCount} loaded moments`}
          </span>
          <span className="sc-td__filter-actions">
            {hasMore && (
              <button
                type="button"
                className="sc-outline-pill"
                disabled={loadingMore}
                onClick={onLoadMore}
              >
                {loadingMore
                  ? isZh
                    ? '加载中…'
                    : 'Loading…'
                  : isZh
                    ? '继续加载更早记录'
                    : 'Load earlier'}
              </button>
            )}
            {onSearchGlobal && (
              <button type="button" className="sc-outline-pill" onClick={onSearchGlobal}>
                {isZh ? '搜全部记录 OCR' : 'Search all OCR'}
              </button>
            )}
          </span>
        </div>
      )}

      {visibleDays.length === 0 ? (
        <div className="sc-td__empty">
          <span>
            {filterNeedle
              ? isZh
                ? `当前主题标题中未匹配到 “${filterQuery.trim()}”。`
                : `No moments in this thread matched "${filterQuery.trim()}".`
              : isZh
                ? '当前时间范围内暂无该主题的活动记录。'
                : 'No moments for this thread in the selected range.'}
          </span>
          {filterNeedle && onSearchGlobal && (
            <button type="button" className="sc-outline-pill" onClick={onSearchGlobal}>
              {isZh ? '在全部记录中搜 OCR' : 'Search across all history'}
            </button>
          )}
          {!filterNeedle && scopeDays !== 0 && (
            <button
              type="button"
              className="sc-outline-pill"
              onClick={() => onChangeScopeDays(0)}
            >
              {isZh ? '查看全部历史' : 'Show all history'}
            </button>
          )}
        </div>
      ) : (
        visibleDays.map((group) => {
          const runs = groupMomentsChronologically(group.moments);
          const dayMs =
            group.durationMs ?? group.moments.reduce((acc, m) => acc + m.durationMs, 0);
          return (
            <div key={group.dayKey} className="sc-td__day">
              <div className="sc-td__day-head">
                <span className="sc-section-label">{formatFullDayHeading(group.dayKey, isZh)}</span>
                {dayMs > 0 && (
                  <span className="sc-td__day-dur sc-mono">{formatSimpleDuration(dayMs)}</span>
                )}
              </div>
              {runs.map((run, rIdx) =>
                run.kind === 'shots' ? (
                  <div key={`s-${rIdx}`} className="sc-moments-grid">
                    {run.moments.map((m) => {
                      const isSelected =
                        selectedMomentId !== null &&
                        (selectedMomentId === m.id || m.sessionIds.includes(selectedMomentId));
                      return (
                        <button
                          key={m.id}
                          type="button"
                          className="sc-moment-card"
                          data-selected={isSelected ? 'true' : 'false'}
                          onClick={() => onSelectMoment(group.dayKey, m)}
                        >
                          <SimpleShot
                            frame={m.cover}
                            thumbWidth={760}
                            useWindowCrop
                            placeholderText={m.appName}
                          />
                          <div className="sc-moment-card__meta">
                            <span className="sc-moment-card__time sc-mono">
                              {formatClockHM(m.startMs)}
                            </span>
                            <span className="sc-moment-card__title" title={m.title}>
                              {m.title}
                            </span>
                            {m.durationMs >= 60_000 && (
                              <span className="sc-moment-card__dur sc-mono">
                                {formatSimpleDuration(m.durationMs)}
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div key={`c-${rIdx}`} className="sc-moments-chips">
                    {run.moments.map((m) => {
                      const isSelected =
                        selectedMomentId !== null &&
                        (selectedMomentId === m.id || m.sessionIds.includes(selectedMomentId));
                      return (
                        <button
                          key={m.id}
                          type="button"
                          className="sc-moment-chip"
                          data-selected={isSelected ? 'true' : 'false'}
                          onClick={() => onSelectMoment(group.dayKey, m)}
                        >
                          <span className="sc-moment-card__time sc-mono">
                            {formatClockHM(m.startMs)}
                          </span>
                          <span className="sc-moment-card__title" title={m.title}>
                            {m.title}
                          </span>
                          <span className="sc-moment-chip__dur sc-mono">
                            {formatSimpleDuration(m.durationMs)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ),
              )}
            </div>
          );
        })
      )}

      {data.days.length > 0 && (
        <div ref={sentinelRef} className="sc-td__more">
          {hasMore ? (
            <button
              type="button"
              className="sc-outline-pill"
              disabled={loadingMore}
              onClick={onLoadMore}
            >
              {loadingMore && <Loader2 size={12} strokeWidth={2.2} className="sc-spin" />}
              <span>
                {loadingMore
                  ? isZh
                    ? '正在加载更早动态…'
                    : 'Loading earlier moments…'
                  : isZh
                    ? '加载更早动态'
                    : 'Load earlier moments'}
              </span>
            </button>
          ) : (
            activeDaysCount > 1 &&
            oldestDayKey && (
              <span className="sc-td__end-hint sc-mono">
                {isZh
                  ? `已按时间倒序展示至最早记录（${oldestDayKey}）`
                  : `Showing all moments back to ${oldestDayKey}`}
              </span>
            )
          )}
        </div>
      )}

      {renaming && (
        <div
          className="sc-modal-backdrop"
          onClick={(e) => {
            e.stopPropagation();
            setRenaming(false);
          }}
        >
          <div
            className="sc-modal-card"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setRenaming(false);
              }
            }}
          >
            <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 10 }}>
              {isZh ? '重命名主题' : 'Rename thread'}
            </div>
            <input
              autoFocus
              value={renameText}
              onChange={(e) => setRenameText(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commitRename();
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setRenaming(false);
                }
              }}
              style={{
                width: '100%',
                height: 34,
                padding: '0 12px',
                borderRadius: 10,
                border: '1px solid var(--sc-hairline)',
                background: 'var(--sc-wash)',
                color: 'var(--sc-ink)',
                fontSize: 13.5,
                outline: 'none',
              }}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
              <button type="button" className="sc-pill" onClick={() => setRenaming(false)}>
                {isZh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                className="sc-pill sc-pill--prominent"
                onClick={commitRename}
              >
                {isZh ? '重命名' : 'Rename'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function SimpleSearchView({
  data,
  currentQuery,
  isZh,
  onOpenHit,
  onRefreshSearch,
}: {
  data: SimpleSearchPayload;
  currentQuery?: string;
  isZh: boolean;
  onOpenHit: (hit: SimpleSearchHit) => void;
  onRefreshSearch?: () => void;
}) {
  const qc = useQueryClient();
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [kbActive, setKbActive] = useState(false);
  const [liveOcr, setLiveOcr] = useState<LocalOcrBackfillStatus | null>(null);
  const [busyAction, setBusyAction] = useState<'start' | 'pause' | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const lastLiveRefreshDoneRef = useRef<number>(0);
  const ocrEventSeqRef = useRef<number>(0);

  // 每次进入搜索页即同步后端实时补识与暂停断点状态，退出重进或重启后进度条不丢失
  const ocrStatusQuery = useQuery({
    queryKey: ['sr-local-ocr-status', 'all'],
    queryFn: () => screenRecord.localOcrStatus(null),
    staleTime: 0,
  });

  useEvent('screen-record-local-ocr-progress', (st) => {
    // 单日范围补识不覆写全局进度缓存
    if (st.scope === 'day' && st.dayKey) return;
    ocrEventSeqRef.current += 1;
    setLiveOcr(st);
    qc.setQueryData(['sr-local-ocr-status', 'all'], st);
    // 补识过程中每推进 20 帧或结束时柔刷一次搜索结果，让新识别出的画面实时浮现
    if (!st.running) {
      lastLiveRefreshDoneRef.current = 0;
      if (st.succeeded > 0) onRefreshSearch?.();
    } else if (st.succeeded - lastLiveRefreshDoneRef.current >= 20) {
      lastLiveRefreshDoneRef.current = st.succeeded;
      onRefreshSearch?.();
    }
  });

  const ocrStatus = liveOcr ?? ocrStatusQuery.data ?? null;
  const isRunning = Boolean(ocrStatus?.running);
  const isPausing = Boolean(isRunning && (busyAction === 'pause' || ocrStatus?.paused));
  const isAutoIdle = Boolean(ocrStatus?.running && ocrStatus?.autoIdle);
  const pendingOcr = ocrStatus ? ocrStatus.pendingCount : (data.pendingOcrCount ?? 0);
  const isPaused = Boolean(!isRunning && ocrStatus?.paused && pendingOcr > 0);
  const totalCount = ocrStatus
    ? Math.max(
        ocrStatus.batchTotal ?? 0,
        ocrStatus.total ?? 0,
        (ocrStatus.batchDone ?? ocrStatus.processed ?? 0) + pendingOcr,
      )
    : pendingOcr;
  const doneCount = ocrStatus
    ? Math.min(totalCount, ocrStatus.batchDone ?? ocrStatus.processed ?? 0)
    : 0;
  const pct = totalCount > 0 ? Math.min(100, Math.round((doneCount / totalCount) * 100)) : 0;
  const showOcrCard = isRunning || pendingOcr > 0;
  const hitsMatchCurrentQuery = !currentQuery || data.query === currentQuery;

  useEffect(() => {
    setSelectedIdx(0);
    setKbActive(false);
  }, [data.query, data.hits.length]);

  const safeIdx = data.hits.length > 0 ? Math.min(selectedIdx, data.hits.length - 1) : 0;

  // 支持纯键盘选卡：在搜索框内按 ↓ / Enter 快速挑中并打开；离开输入框支持 ↑/↓/←/→ 四向巡航
  useEffect(() => {
    if (data.hits.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const active = document.activeElement as HTMLElement | null;
      const inInput = Boolean(
        active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable),
      );
      const onExternalButton = Boolean(
        active && active.tagName === 'BUTTON' && !active.closest('.sc-search-grid'),
      );
      const cols = window.innerWidth <= 780 ? 1 : 2;
      if (e.key === 'Enter') {
        if (onExternalButton || !hitsMatchCurrentQuery) return;
        const hit = data.hits[safeIdx];
        if (hit && (kbActive || inInput)) {
          e.preventDefault();
          onOpenHit(hit);
        }
        return;
      }
      if (inInput) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          active?.blur();
          setKbActive(true);
          setSelectedIdx(0);
        }
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setKbActive(true);
        setSelectedIdx((i) => Math.min(data.hits.length - 1, i + 1));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setKbActive(true);
        setSelectedIdx((i) => Math.max(0, i - 1));
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setKbActive(true);
        setSelectedIdx((i) => Math.min(data.hits.length - 1, i + cols));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setKbActive(true);
        setSelectedIdx((i) => Math.max(0, i - cols));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [data.hits, hitsMatchCurrentQuery, kbActive, onOpenHit, safeIdx]);

  useEffect(() => {
    if (!kbActive) return;
    const el = gridRef.current?.querySelector<HTMLButtonElement>('[data-selected="true"]');
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [kbActive, safeIdx]);

  const handleStartOrResume = () => {
    if (busyAction) return;
    setBusyAction('start');
    const seqAtCall = ocrEventSeqRef.current;
    void screenRecord
      .localOcrBackfillStart({ scope: 'all' })
      .then((st) => {
        if (ocrEventSeqRef.current === seqAtCall) {
          setLiveOcr(st);
          qc.setQueryData(['sr-local-ocr-status', 'all'], st);
        }
      })
      .catch(notify.error)
      .finally(() => setBusyAction(null));
  };

  const handlePause = () => {
    if (busyAction || isPausing) return;
    setBusyAction('pause');
    const seqAtCall = ocrEventSeqRef.current;
    void screenRecord
      .localOcrBackfillCancel()
      .then((st) => {
        // 若期间已收到 worker 终态（running=false），绝不用更早的 running=true 快照覆盖
        if (ocrEventSeqRef.current === seqAtCall) {
          setLiveOcr(st);
          qc.setQueryData(['sr-local-ocr-status', 'all'], st);
        }
      })
      .catch(notify.error)
      .finally(() => setBusyAction(null));
  };

  return (
    <div className="sc-threads" style={{ paddingTop: 22 }}>
      <div style={{ fontSize: 12.5, color: 'var(--sc-ink6)', marginBottom: showOcrCard ? 12 : 22 }}>
        {data.total === 0
          ? isZh
            ? `未在历史画面中找到“${data.query}”。`
            : `Nothing on screen matched “${data.query}”.`
          : isZh
            ? `共 ${data.total} 条命中画面 · 按最新排序`
            : `${data.total} moments · newest first`}
      </div>

      {showOcrCard && (
        <div className="sc-search-pending">
          <div className="sc-search-pending__top">
            <div className="sc-search-pending__info">
              <div className="sc-search-pending__title">
                {isRunning
                  ? isZh
                    ? `${isAutoIdle ? '空闲自动识字中' : '正在本地补识画面文字'} · ${doneCount} / ${totalCount}（${pct}%）`
                    : `${isAutoIdle ? 'Auto-indexing while idle' : 'Indexing captures'} · ${doneCount} / ${totalCount} (${pct}%)`
                  : isPaused
                    ? isZh
                      ? `本地补识已暂停 · 已完成 ${doneCount} / ${totalCount}（${pct}%）`
                      : `Indexing paused · ${doneCount} / ${totalCount} (${pct}%)`
                    : isZh
                      ? `还有 ${pendingOcr} 帧画面待本地识字，可能包含你要找的内容`
                      : `${pendingOcr} captures are still waiting for local OCR indexing`}
              </div>
              {(isRunning || isPaused) && (
                <div className="sc-search-pending__sub sc-mono">
                  {isRunning
                    ? isZh
                      ? `剩余 ${pendingOcr} 帧 · 切出页面或重启软件将自动继续`
                      : `${pendingOcr} left · resumes automatically across restarts`
                    : isZh
                      ? `剩余 ${pendingOcr} 帧 · 已释放识别进程内存，随时可继续`
                      : `${pendingOcr} left · OCR RAM freed, resume anytime`}
                </div>
              )}
            </div>
            {isRunning ? (
              <button
                type="button"
                className="sc-outline-pill"
                disabled={busyAction !== null || isPausing}
                onClick={handlePause}
              >
                <Pause size={11} strokeWidth={2.2} />
                <span>{isPausing ? (isZh ? '暂停中…' : 'Pausing…') : isZh ? '暂停' : 'Pause'}</span>
              </button>
            ) : (
              <button
                type="button"
                className="sc-outline-pill"
                disabled={busyAction !== null}
                onClick={handleStartOrResume}
              >
                <Play size={11} strokeWidth={2.2} />
                <span>
                  {isPaused
                    ? isZh
                      ? '继续补识'
                      : 'Resume'
                    : isZh
                      ? '立即补识'
                      : 'Index now'}
                </span>
              </button>
            )}
          </div>

          {(isRunning || isPaused) && totalCount > 0 && (
            <div className="sc-ocr-bar__track" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
              <div
                className="sc-ocr-bar__fill"
                data-paused={isPaused ? 'true' : 'false'}
                style={{ width: `${Math.max(pct, isRunning ? 2 : 0)}%` }}
              />
            </div>
          )}
        </div>
      )}

      <div ref={gridRef} className="sc-search-grid">
        {data.hits.map((hit, idx) => {
          const hasRects = Boolean(hit.matchRects && hit.matchRects.length > 0);
          return (
            <button
              key={hit.frame.id}
              type="button"
              className="sc-moment-card"
              data-selected={kbActive && idx === safeIdx ? 'true' : 'false'}
              onMouseEnter={() => {
                if (kbActive) setKbActive(false);
              }}
              onClick={() => onOpenHit(hit)}
            >
              <div style={{ position: 'relative' }}>
                <SimpleShot
                  frame={hit.frame}
                  fullRes
                  preserveFrameAspect
                  matchRects={hit.matchRects}
                />
                {!hasRects && hit.matchedLine && (
                  <div
                    style={{
                      position: 'absolute',
                      left: 8,
                      right: 8,
                      bottom: 8,
                      padding: '3px 7px',
                      borderRadius: 5,
                      background: 'rgba(245, 197, 66, 0.22)',
                      border: '1.5px solid #f5c542',
                      backdropFilter: 'blur(6px)',
                      color: '#fff',
                      textShadow: '0 1px 2px rgba(0,0,0,0.75)',
                      fontSize: 11,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {hit.matchedLine}
                  </div>
                )}
              </div>
              <div
                style={{
                  fontSize: 13.5,
                  fontWeight: 500,
                  color: 'var(--sc-ink2)',
                  marginTop: 9,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {hit.title}
              </div>
              <div
                className="sc-mono"
                style={{ fontSize: 12, color: 'var(--sc-ink6)', marginTop: 2 }}
              >
                {hit.dayKey.slice(5)} · {formatClockHM(hit.frame.tsMs)} · {hit.frame.appName}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
