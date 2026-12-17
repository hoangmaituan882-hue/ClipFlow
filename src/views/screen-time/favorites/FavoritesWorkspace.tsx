// 「收藏」星标画面聚合墙（Apple 照片风格按日分组）：
// 所有被星标的截图默认永不自动压缩与清理，可按应用/关键词筛选、直达纯大图预览或带图问 AI。

import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Copy, FileText, FolderOpen, Image as ImageIcon, LocateFixed, Star } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { clipboard, screenRecord } from '@/lib/ipc';
import { assetUrl, srThumbUrl } from '@/lib/platform';
import type { SrFrameItem } from '@/lib/types';
import { SearchField, Select } from '@/ui/controls';
import { ContextMenu, type MenuItemSpec, notify } from '@/ui/overlays';

import { fallbackColorForName, formatClock, shiftDayKey, todayDayKey } from '../format';
import { useScreenTime } from '../useScreenTimeState';

function dayKeyOfTs(tsMs: number): string {
  const d = new Date(tsMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatDayHeading(dk: string, isZh: boolean, lang: string): string {
  const today = todayDayKey();
  if (dk === today) return isZh ? '今天' : 'Today';
  if (dk === shiftDayKey(today, -1)) return isZh ? '昨天' : 'Yesterday';
  const [y, m, d] = dk.split('-').map(Number);
  const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
  if (isZh) {
    const wd = dt.toLocaleDateString('zh-CN', { weekday: 'short' });
    return `${m}月${d}日 · ${wd}`;
  }
  return dt.toLocaleDateString(lang, { month: 'short', day: 'numeric', weekday: 'short' });
}

export function FavoritesWorkspace({
  onOpenLightbox,
}: {
  onOpenLightbox: (frames: SrFrameItem[], index: number) => void;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();

  const [query, setQuery] = useState('');
  const [appFilter, setAppFilter] = useState<string>('');
  const [showColdSkeleton, setShowColdSkeleton] = useState(false);

  const { data: frames = [], isLoading } = useQuery({
    queryKey: ['sr-favorites', query.trim()],
    queryFn: () =>
      screenRecord.searchFrames(query.trim(), {
        starredOnly: true,
        limit: 200,
      }),
    placeholderData: keepPreviousData,
  });

  useEffect(() => {
    if (!isLoading || frames.length > 0) {
      setShowColdSkeleton(false);
      return;
    }
    const timer = window.setTimeout(() => setShowColdSkeleton(true), 150);
    return () => window.clearTimeout(timer);
  }, [isLoading, frames.length]);

  const appOptions = useMemo(() => {
    const map = new Map<number, string>();
    for (const f of frames) {
      if (!map.has(f.appId)) map.set(f.appId, f.appName);
    }
    return Array.from(map.entries())
      .sort((a, b) => a[1].localeCompare(b[1]))
      .map(([id, name]) => ({ value: String(id), label: name }));
  }, [frames]);

  const filtered = useMemo(() => {
    if (!appFilter) return frames;
    const id = Number(appFilter);
    return frames.filter((f) => f.appId === id);
  }, [frames, appFilter]);

  const grouped = useMemo(() => {
    const map = new Map<string, SrFrameItem[]>();
    for (const f of filtered) {
      const dk = dayKeyOfTs(f.tsMs);
      const list = map.get(dk);
      if (list) list.push(f);
      else map.set(dk, [f]);
    }
    return Array.from(map.entries());
  }, [filtered]);

  const unstarFrame = async (frame: SrFrameItem) => {
    try {
      await screenRecord.toggleFrameStar(frame.id, false);
      void qc.invalidateQueries({ queryKey: ['sr-favorites'] });
      void qc.invalidateQueries({ queryKey: ['sr-storage-overview'] });
      notify.success(isZh ? '已取消收藏' : 'Removed from favorites');
    } catch (err) {
      notify.error(err);
    }
  };

  const handleUnstar = (e: React.MouseEvent, frame: SrFrameItem) => {
    e.stopPropagation();
    void unstarFrame(frame);
  };

  const buildCardMenu = (frame: SrFrameItem, globalIdx: number): MenuItemSpec[] => {
    const items: MenuItemSpec[] = [
      {
        label: isZh ? '查看详情' : 'Open Detail',
        icon: ImageIcon,
        onSelect: () => onOpenLightbox(filtered, Math.max(0, globalIdx)),
      },
      {
        label: isZh ? '在时间线中定位' : 'Locate in Timeline',
        icon: LocateFixed,
        onSelect: () => st.locateFrameInTimeline(frame),
      },
      {
        label: isZh ? '复制原图' : 'Copy Image',
        icon: Copy,
        onSelect: () => {
          void screenRecord
            .copyFrameImage(frame.id)
            .then(() => notify.success(isZh ? '已复制原图' : 'Image copied'))
            .catch(notify.error);
        },
      },
    ];
    if (frame.ocrText.trim()) {
      items.push({
        label: isZh ? '复制识别文字' : 'Copy Recognized Text',
        icon: FileText,
        onSelect: () => {
          void clipboard
            .copyText(frame.ocrText.trim())
            .then(() => notify.success(isZh ? '已复制识别文字' : 'Text copied'))
            .catch(notify.error);
        },
      });
    }
    items.push(
      {
        label: isZh ? '打开所在文件夹' : 'Show in Folder',
        icon: FolderOpen,
        onSelect: () => void screenRecord.revealFrameInFolder(frame.id).catch(notify.error),
      },
      {
        label: isZh ? '问 AI' : 'Ask AI',
        icon: Bot,
        onSelect: () => st.askAboutFrame(frame),
      },
    );
    items.push({ separator: true });
    items.push({
      label: isZh ? '取消收藏' : 'Remove Favorite',
      icon: Star,
      danger: true,
      onSelect: () => void unstarFrame(frame),
    });
    return items;
  };

  return (
    <div className="st-fav-page">
      <header className="st-fav-head">
        <div className="st-fav-head__title">
          <h2>{isZh ? '收藏' : 'Favorites'}</h2>
          <span className="cn-numeric">
            {isZh ? `${filtered.length} 张画面 · 永久保留` : `${filtered.length} saved · kept forever`}
          </span>
        </div>

        <div className="st-fav-head__tools">
          {appOptions.length > 1 && (
            <Select
              size="sm"
              ariaLabel={isZh ? '按应用筛选' : 'Filter by app'}
              value={appFilter}
              onChange={setAppFilter}
              options={[
                { value: '', label: isZh ? '全部应用' : 'All apps' },
                ...appOptions,
              ]}
            />
          )}
          <SearchField
            value={query}
            onChange={setQuery}
            placeholder={isZh ? '搜索收藏画面文字或标题…' : 'Search saved frames…'}
            style={{ width: 220 }}
          />
        </div>
      </header>

      {isLoading && frames.length === 0 ? (
        showColdSkeleton ? (
          <div className="st-fav-grid" aria-busy="true">
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="st-card st-skel-card" style={{ height: 186 }} />
            ))}
          </div>
        ) : null
      ) : filtered.length === 0 ? (
        <div className="st-card st-empty">
          <Star size={28} strokeWidth={1.4} style={{ color: 'var(--st-ink-3)', opacity: 0.55 }} />
          <h3 className="st-empty__title">
            {query.trim() || appFilter
              ? isZh
                ? '没有匹配的收藏'
                : 'No matching favorites'
              : isZh
                ? '暂无收藏'
                : 'No favorites yet'}
          </h3>
          <p className="st-empty__sub">
            {isZh
              ? '在大图预览中点亮星标即可保留关键画面。'
              : 'Star any frame in the viewer to keep it here.'}
          </p>
        </div>
      ) : (
        <div className="st-fav-groups">
          {grouped.map(([dk, list]) => (
            <section key={dk} className="st-fav-group">
              <div className="st-fav-group__head">
                <h3>{formatDayHeading(dk, isZh, i18n.language)}</h3>
                <span className="cn-numeric">{list.length}</span>
              </div>

              <div className="st-fav-grid">
                {list.map((frame) => {
                  const globalIdx = filtered.findIndex((x) => x.id === frame.id);
                  const iconSrc = assetUrl(frame.appIcon);
                  const bg = frame.appColor || fallbackColorForName(frame.appName);
                  return (
                    <ContextMenu key={frame.id} items={buildCardMenu(frame, globalIdx)}>
                      <article
                        className="st-fav-card"
                        tabIndex={0}
                        role="button"
                        onClick={() => onOpenLightbox(filtered, Math.max(0, globalIdx))}
                        onKeyDown={(e) => {
                          if (e.target !== e.currentTarget) return;
                          if (e.key === ' ' || e.key === 'Enter') {
                            e.preventDefault();
                            onOpenLightbox(filtered, Math.max(0, globalIdx));
                          }
                        }}
                      >
                        <div className="st-fav-card__thumb">
                          <img
                            src={srThumbUrl(frame.id, frame.fileRev, frame.relPath)}
                            alt=""
                            loading="lazy"
                            decoding="async"
                            className="st-sensitive"
                          />
                          <div className="st-fav-card__actions">
                            <button
                              type="button"
                              className="st-fav-card__btn"
                              title={isZh ? '问 AI' : 'Ask AI'}
                              aria-label={isZh ? '问 AI' : 'Ask AI'}
                              onClick={(e) => {
                                e.stopPropagation();
                                st.askAboutFrame(frame);
                              }}
                            >
                              <Bot size={13} strokeWidth={1.6} />
                            </button>
                            <button
                              type="button"
                              className="st-fav-card__btn is-star"
                              title={isZh ? '取消收藏' : 'Remove favorite'}
                              aria-label={isZh ? '取消收藏' : 'Remove favorite'}
                              onClick={(e) => handleUnstar(e, frame)}
                            >
                              <Star size={13} strokeWidth={1.6} fill="currentColor" />
                            </button>
                          </div>
                        </div>

                        <div className="st-fav-card__meta">
                          <span
                            className="st-vtl__app-ico"
                            style={{ width: 16, height: 16, background: iconSrc ? 'transparent' : bg }}
                          >
                            {iconSrc ? (
                              <img src={iconSrc} alt="" decoding="async" />
                            ) : (
                              frame.appName.slice(0, 1).toUpperCase()
                            )}
                          </span>
                          <span className="cn-truncate st-sensitive st-fav-card__app">
                            {frame.appName}
                          </span>
                          <span className="cn-numeric st-fav-card__time">{formatClock(frame.tsMs)}</span>
                        </div>
                        {frame.subwindowName && (
                          <div className="st-fav-card__sub cn-truncate st-sensitive">
                            {frame.subwindowName}
                          </div>
                        )}
                        {frame.note?.trim() && (
                          <div className="st-ft-card__note cn-truncate" style={{ margin: '0 10px 8px' }} title={frame.note}>
                            {frame.note.trim()}
                          </div>
                        )}
                      </article>
                    </ContextMenu>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
