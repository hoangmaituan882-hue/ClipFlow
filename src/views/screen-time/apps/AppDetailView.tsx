// 应用详情推入视图（支持日/周/月切换、子窗口列表、时间轴实时预览截图、应用延时回放、单应用自定义截屏策略与清空确认）。

import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, SlidersHorizontal, Star, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { assetUrl, srThumbUrl } from '@/lib/platform';
import type { ScreenStage, SrFrameItem } from '@/lib/types';
import { AnimatedValue, Collapsible, Select, Switch } from '@/ui/controls';
import { confirmDialog, notify } from '@/ui/overlays';

import {
  fallbackColorForName,
  formatClock,
  formatDuration,
  formatDurationLong,
  stageColorVar,
  todayDayKey,
} from '../format';
import { ReplayCard } from '../replay/ReplayCard';
import { ScreenTimeSegmented } from '../ScreenTimeSegmented';
import { useScreenTime } from '../useScreenTimeState';

type AppRange = '1' | '7' | '30';

export function AppDetailView({
  appId,
  onBack,
  onOpenLightbox,
}: {
  appId: number;
  onBack: () => void;
  onOpenLightbox: (frames: SrFrameItem[], index: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  const [range, setRange] = useState<AppRange>('1');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [scrubFrame, setScrubFrame] = useState<SrFrameItem | null>(null);
  const [starredOnly, setStarredOnly] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(48);
  const [showColdSkeleton, setShowColdSkeleton] = useState(false);

  const { data, isLoading, isPlaceholderData } = useQuery({
    queryKey: ['sr-app-detail', appId, st.dayKey, range],
    queryFn: () => screenRecord.appDetail(appId, st.dayKey, Number(range)),
    placeholderData: keepPreviousData,
  });

  // 切换应用、日期或时间范围时立即清空旧的滑动预览帧与分页上限，避免残留旧帧（P2-07）
  useEffect(() => {
    setScrubFrame(null);
    setVisibleLimit(48);
  }, [appId, st.dayKey, range]);

  useEffect(() => {
    if (!isLoading || data) {
      setShowColdSkeleton(false);
      return;
    }
    const timer = window.setTimeout(() => setShowColdSkeleton(true), 150);
    return () => window.clearTimeout(timer);
  }, [isLoading, data]);

  // View Transition 后无障碍焦点路由至详情标题
  useEffect(() => {
    headingRef.current?.focus();
  }, [appId]);

  const rangeOptions = useMemo<{ value: AppRange; label: string }[]>(
    () => [
      { value: '1', label: t('screenTime.periods.day') },
      { value: '7', label: t('screenTime.periods.week') },
      { value: '30', label: t('screenTime.periods.month') },
    ],
    [t],
  );

  const starredCount = useMemo(
    () => (data?.frames ?? []).reduce((acc, f) => acc + (f.starred ? 1 : 0), 0),
    [data?.frames],
  );

  const visibleFrames = useMemo(() => {
    const all = data?.frames ?? [];
    return starredOnly ? all.filter((f) => f.starred) : all;
  }, [data?.frames, starredOnly]);

  if (isLoading && !data) {
    if (!showColdSkeleton) return null;
    return (
      <div className="st-skel-stack" aria-busy="true">
        <div className="st-card st-skel-card" style={{ height: 110 }} />
        <div className="st-card st-skel-card" style={{ height: 220 }} />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="st-card st-empty">
        <button type="button" className="st-pill-btn" onClick={onBack}>
          <ArrowLeft size={14} />
          <span>{t('screenTime.tabs.apps')}</span>
        </button>
      </div>
    );
  }

  const app = data.app;
  const isStalePlaceholder =
    isPlaceholderData || data.app.id !== appId || data.dayKey !== st.dayKey;
  const totalHistoryFrames = data.totalFrames ?? Math.max(data.monthFrames, data.todayFrames);
  const rangeTotalFrames = data.rangeTotalFrames ?? data.frames.length;
  const isViewingToday = st.dayKey === todayDayKey();
  const activeScrubFrame =
    scrubFrame && data.frames.some((f) => f.id === scrubFrame.id) ? scrubFrame : null;
  const iconSrc = assetUrl(app.iconRelPath);
  const color = app.dominantColor || fallbackColorForName(app.displayName);

  const handlePatchApp = async (patch: Parameters<typeof screenRecord.updateApp>[0]) => {
    try {
      await screenRecord.updateApp(patch);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['sr-app-detail', appId] }),
        qc.invalidateQueries({ queryKey: ['sr-apps'] }),
        qc.invalidateQueries({ queryKey: ['sr-day'] }),
        qc.invalidateQueries({ queryKey: ['sr-sidebar'] }),
        qc.invalidateQueries({ queryKey: ['sr-pulse-categories'] }),
      ]);
    } catch (err) {
      notify.error(err);
    }
  };

  const handleDeleteAllFrames = async () => {
    if (isStalePlaceholder) return;
    const ok = await confirmDialog({
      title: isZh ? `删除「${app.displayName}」的全部截图` : `Delete all frames for ${app.displayName}`,
      body: isZh
        ? '不可恢复；不会把应用从记录范围移除，时长记录会完整保留。'
        : 'This cannot be undone. The app will remain tracked.',
      danger: true,
    });
    if (!ok) return;
    try {
      const removed = await screenRecord.deleteAppFrames(app.id);
      notify.success(isZh ? `已清理 ${removed} 帧截图` : `Deleted ${removed} frames`);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['sr-app-detail', appId] }),
        qc.invalidateQueries({ queryKey: ['sr-apps'] }),
        qc.invalidateQueries({ queryKey: ['sr-day'] }),
        qc.invalidateQueries({ queryKey: ['sr-day-frames'] }),
        qc.invalidateQueries({ queryKey: ['sr-sidebar'] }),
        qc.invalidateQueries({ queryKey: ['sr-storage-overview'] }),
        qc.invalidateQueries({ queryKey: ['sr-favorites'] }),
      ]);
    } catch (err) {
      notify.error(err);
    }
  };

  const handleTimelineScrub = (e: React.MouseEvent<HTMLDivElement>) => {
    if (isStalePlaceholder || data.frames.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const idx = Math.min(data.frames.length - 1, Math.floor(ratio * data.frames.length));
    setScrubFrame(data.frames[idx] ?? null);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* 顶部推入返回栏 + 日/周/月切换 + 单应用设置开关 */}
      <div className="st-card" style={{ padding: '14px 18px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <button type="button" className="st-pill-btn" onClick={onBack}>
              <ArrowLeft size={14} />
              <span>{t('screenTime.tabs.apps')}</span>
            </button>
            <div
              className="st-app-icon"
              style={{
                width: 34,
                height: 34,
                background: iconSrc ? 'transparent' : color,
                viewTransitionName: 'st-app-hero-icon',
              }}
            >
              {iconSrc ? <img src={iconSrc} alt="" /> : app.displayName.slice(0, 1).toUpperCase()}
            </div>
            <div style={{ minWidth: 0 }}>
              <h2
                ref={headingRef}
                tabIndex={-1}
                className="st-card__title st-sensitive"
                style={{ fontSize: 16, outline: 'none' }}
              >
                {app.displayName}
              </h2>
              <span style={{ fontSize: 11.5, color: 'var(--st-ink-3)' }}>{app.exeKey}</span>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ScreenTimeSegmented options={rangeOptions} value={range} onChange={setRange} />
            <button
              type="button"
              className={`st-pill-btn${settingsOpen ? ' st-pill-btn--primary' : ''}`}
              onClick={() => setSettingsOpen((v) => !v)}
            >
              <SlidersHorizontal size={13} />
              <span>{isZh ? '截图设置' : 'Capture Settings'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* 使用概况 5 指标卡片（精确对齐用户设计：今天 / 近7天 / 近30天 / 活跃日均 / 一天中的时段） */}
      <section
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))',
          gap: 10,
        }}
      >
        <article className="st-kpi-tile">
          <span className="st-kpi-tile__label">
            {isViewingToday ? (isZh ? '今天' : 'Today') : isZh ? `所选日 (${st.dayKey})` : `Selected (${st.dayKey})`}
          </span>
          <span className="st-kpi-tile__val cn-numeric">
            <AnimatedValue value={formatDurationLong(data.todayMs, i18n.language)} variant="pop" />
          </span>
          <span className="st-kpi-tile__sub cn-numeric">
            <AnimatedValue value={`${data.todayFrames} ${isZh ? '帧' : 'frames'}`} />
          </span>
        </article>
        <article className="st-kpi-tile">
          <span className="st-kpi-tile__label">{isZh ? '近 7 天' : 'Last 7 days'}</span>
          <span className="st-kpi-tile__val cn-numeric">
            <AnimatedValue value={formatDurationLong(data.weekMs, i18n.language)} />
          </span>
          <span className="st-kpi-tile__sub cn-numeric">
            <AnimatedValue value={`${data.weekFrames} ${isZh ? '帧' : 'frames'}`} />
          </span>
        </article>
        <article className="st-kpi-tile">
          <span className="st-kpi-tile__label">{isZh ? '近 30 天' : 'Last 30 days'}</span>
          <span className="st-kpi-tile__val cn-numeric">
            <AnimatedValue value={formatDurationLong(data.monthMs, i18n.language)} />
          </span>
          <span className="st-kpi-tile__sub cn-numeric">
            <AnimatedValue value={`${data.monthFrames} ${isZh ? '帧' : 'frames'}`} />
          </span>
        </article>
        <article className="st-kpi-tile">
          <span className="st-kpi-tile__label">{isZh ? '每天' : 'Daily average'}</span>
          <span className="st-kpi-tile__val cn-numeric">
            <AnimatedValue value={formatDuration(data.dailyAvgMs)} />
          </span>
          <span className="st-kpi-tile__sub cn-numeric">
            {isZh ? `活跃日平均 · ${data.activeDays30}天` : `${data.activeDays30} active days`}
          </span>
        </article>
        <article className="st-kpi-tile">
          <span className="st-kpi-tile__label">{isZh ? '一天中的时段' : 'Peak window'}</span>
          <span className="st-kpi-tile__val cn-numeric" style={{ fontSize: 18 }}>
            <AnimatedValue value={data.peakWindow ?? '—'} />
          </span>
          <span className="st-kpi-tile__sub">{isZh ? '最常活跃区间' : 'Most active'}</span>
        </article>
      </section>

      {/* 单应用自定义截屏设置面板（复用 ClipFlow 原生 2g Collapsible + Switch + Select） */}
      <Collapsible open={settingsOpen}>
          <section className="st-card" style={{ marginBottom: 4 }}>
            <div className="st-card__head">
              <div>
                <h3 className="st-card__title">
                  {isZh ? '对这个应用使用自定义设置' : 'Custom settings for this app'}
                </h3>
                <span style={{ fontSize: 12, color: 'var(--st-ink-3)' }}>
                  {app.customEnabled
                    ? isZh
                      ? '已自定义——下方未设置的项仍跟随全局'
                      : 'Customized — unset items follow global defaults'
                    : isZh
                      ? '当前全部跟随全局设置'
                      : 'Following global defaults'}
                </span>
              </div>
              <Switch
                checked={app.customEnabled}
                label={isZh ? '对这个应用使用自定义设置' : 'Custom settings for this app'}
                onChange={(v) => void handlePatchApp({ appId: app.id, customEnabled: v })}
              />
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
              <div className="st-field">
                <label>{isZh ? '截屏间隔' : 'Capture interval'}</label>
                <Select
                  size="lg"
                  disabled={!app.customEnabled}
                  ariaLabel={isZh ? '截屏间隔' : 'Capture interval'}
                  value={app.customIntervalS === null ? 'global' : String(app.customIntervalS)}
                  onChange={(v) =>
                    void handlePatchApp({
                      appId: app.id,
                      customIntervalS: v === 'global' ? null : Number(v),
                    })
                  }
                  options={[
                    { value: 'global', label: isZh ? '跟随全局' : 'Follow global' },
                    { value: '1', label: isZh ? '1 秒' : '1s' },
                    { value: '2', label: isZh ? '2 秒' : '2s' },
                    { value: '3', label: isZh ? '3 秒' : '3s' },
                    { value: '5', label: isZh ? '5 秒' : '5s' },
                    { value: '10', label: isZh ? '10 秒' : '10s' },
                    { value: '15', label: isZh ? '15 秒' : '15s' },
                    { value: '30', label: isZh ? '30 秒' : '30s' },
                    { value: '60', label: isZh ? '1 分钟' : '1 min' },
                    { value: '120', label: isZh ? '2 分钟' : '2 min' },
                    { value: '300', label: isZh ? '5 分钟' : '5 min' },
                    { value: '600', label: isZh ? '10 分钟' : '10 min' },
                  ]}
                />
                <span style={{ fontSize: 11, color: 'var(--st-ink-3)' }}>
                  {isZh ? '该应用在前台时的最小采集间隔' : 'Min interval while app is foreground'}
                </span>
              </div>

              <div className="st-field">
                <label>{isZh ? '单帧目标大小' : 'Target frame size'}</label>
                <Select
                  size="lg"
                  disabled={!app.customEnabled}
                  ariaLabel={isZh ? '单帧目标大小' : 'Target frame size'}
                  value={app.customTargetKb === null ? 'global' : String(app.customTargetKb)}
                  onChange={(v) =>
                    void handlePatchApp({
                      appId: app.id,
                      customTargetKb: v === 'global' ? null : Number(v),
                    })
                  }
                  options={[
                    { value: 'global', label: isZh ? '跟随全局' : 'Follow global' },
                    { value: '0', label: isZh ? '不限体积（按全局画质）' : 'No KB cap (global quality)' },
                    { value: '120', label: '120 KB' },
                    { value: '180', label: '180 KB' },
                    { value: '240', label: '240 KB' },
                    { value: '360', label: '360 KB' },
                    { value: '500', label: '500 KB' },
                  ]}
                />
                <span style={{ fontSize: 11, color: 'var(--st-ink-3)' }}>
                  {isZh ? '限制单帧体积上限时自动调节有损 WebP 质量' : 'Caps size per frame using adaptive lossy WebP'}
                </span>
              </div>

              <div className="st-field">
                <label>{isZh ? '默认分类与记录范围' : 'Default category & scope'}</label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <Select
                    size="lg"
                    style={{ flex: 1 }}
                    ariaLabel={isZh ? '默认分类' : 'Default category'}
                    value={app.defaultStage}
                    onChange={(v) =>
                      void handlePatchApp({ appId: app.id, defaultStage: v as ScreenStage })
                    }
                    options={[
                      { value: 'flow', label: t('screenTime.stages.flow') },
                      { value: 'create', label: t('screenTime.stages.create') },
                      { value: 'browse', label: t('screenTime.stages.browse') },
                      { value: 'distract', label: t('screenTime.stages.distract') },
                    ]}
                  />
                  <Select
                    size="lg"
                    style={{ flex: 1 }}
                    ariaLabel={isZh ? '记录范围' : 'Recording scope'}
                    value={app.privacyMode}
                    onChange={(v) =>
                      void handlePatchApp({
                        appId: app.id,
                        privacyMode: v as 'capture' | 'track_only' | 'ignore',
                      })
                    }
                    options={[
                      { value: 'capture', label: isZh ? '统计并截图' : 'Track + Capture' },
                      { value: 'track_only', label: isZh ? '仅计时不截图' : 'Track only' },
                      { value: 'ignore', label: isZh ? '完全忽略' : 'Ignore' },
                    ]}
                  />
                </div>
              </div>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingTop: 10,
                borderTop: '0.5px solid var(--st-line)',
                gap: 10,
              }}
            >
              <div>
                <div style={{ fontWeight: 600, fontSize: 12.5, color: 'var(--st-distract)' }}>
                  {isZh ? '删除该应用的全部截图' : 'Delete all screenshots for this app'}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--st-ink-3)' }}>
                  {isZh ? '不可恢复；不会把应用从记录范围移除' : 'Irreversible; app stays tracked'}
                </div>
              </div>
              <button
                type="button"
                className="st-pill-btn"
                style={{ color: 'var(--st-distract)', background: 'var(--st-distract-soft)' }}
                disabled={isStalePlaceholder || totalHistoryFrames === 0}
                onClick={() => void handleDeleteAllFrames()}
              >
                <Trash2 size={13} />
                <span>{t('common.delete')}</span>
              </button>
            </div>
          </section>
      </Collapsible>

      {/* 应用按需延时回放 */}
      <ReplayCard
        endDayKey={st.dayKey}
        appId={app.id}
        title={isZh ? `${app.displayName} 回放` : `${app.displayName} Replay`}
        onInspectFrame={(f, all) => {
          const idx = all.findIndex((x) => x.id === f.id);
          onOpenLightbox(all, idx >= 0 ? idx : 0);
        }}
      />

      {/* 应用滑动时间轴 + 实时预览帧 + 子窗口明细 */}
      <section className="st-day-bottom">
        <article className="st-card">
          <div className="st-card__head">
            <h3 className="st-card__title">{isZh ? '子窗口与标签页' : 'Subwindows & Tabs'}</h3>
            <span className="st-card__meta cn-numeric">{data.subwindows.length}</span>
          </div>
          {data.subwindows.length === 0 ? (
            <div style={{ fontSize: 12.5, color: 'var(--st-ink-3)', padding: '12px 0' }}>—</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              {data.subwindows.slice(0, 10).map((sw) => (
                <div key={sw.titleId} className="st-drift-row">
                  <span
                    className="st-legend-dot"
                    style={{ background: stageColorVar(sw.stage) }}
                  />
                  <span className="st-sensitive cn-truncate" style={{ flex: 1 }}>
                    {sw.subwindowName}
                  </span>
                  <span className="cn-numeric" style={{ color: 'var(--st-ink-2)', whiteSpace: 'nowrap' }}>
                    {formatDuration(sw.durationMs)}
                  </span>
                  <Select
                    size="xs"
                    value={sw.stage}
                    ariaLabel={isZh ? '归类并建规则' : 'Classify & save rule'}
                    onChange={(v) => {
                      const target = v as ScreenStage;
                      const pattern = (sw.domain || sw.subwindowName).slice(0, 48);
                      if (!pattern) return;
                      void screenRecord
                        .createRule({
                          matchKind: sw.domain ? 'domain' : 'title',
                          pattern,
                          targetStage: target,
                          priority: 25,
                          origin: 'subwindow',
                        })
                        .then(() => {
                          notify.success(isZh ? '已归类并保存规则' : 'Classified & rule saved');
                          return qc.invalidateQueries({ queryKey: ['sr-app-detail', appId] });
                        })
                        .catch(notify.error);
                    }}
                    options={[
                      { value: 'flow', label: t('screenTime.stages.flow') },
                      { value: 'create', label: t('screenTime.stages.create') },
                      { value: 'browse', label: t('screenTime.stages.browse') },
                      { value: 'distract', label: t('screenTime.stages.distract') },
                    ]}
                  />
                </div>
              ))}
            </div>
          )}
        </article>

        <article className="st-card">
          <div className="st-card__head">
            <h3 className="st-card__title">{isZh ? '时间轴滑动预览' : 'Timeline Scrub Preview'}</h3>
            <span className="st-card__meta cn-numeric">
              {rangeTotalFrames > data.frames.length
                ? isZh
                  ? `已载入 ${data.frames.length} / ${rangeTotalFrames} 帧`
                  : `${data.frames.length} / ${rangeTotalFrames} frames`
                : `${data.frames.length} ${isZh ? '帧' : 'frames'}`}
            </span>
          </div>
          {data.frames.length === 0 ? (
            <div style={{ fontSize: 12.5, color: 'var(--st-ink-3)', padding: '18px 0' }}>
              {isZh ? '暂无截图（仍在计时范围内）' : 'No screenshots yet (app is still tracked)'}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div
                className="st-gantt-track"
                style={{ height: 32 }}
                onMouseMove={handleTimelineScrub}
              >
                {data.frames.map((f, idx) => (
                  <div
                    key={f.id}
                    className="st-gantt-seg"
                    style={{
                      left: `${(idx / Math.max(1, data.frames.length)) * 100}%`,
                      width: `${Math.max(1, 100 / Math.max(1, data.frames.length))}%`,
                      background: stageColorVar(app.defaultStage),
                      opacity: activeScrubFrame?.id === f.id ? 1 : 0.65,
                    }}
                  />
                ))}
              </div>
              {isStalePlaceholder ? (
                <div
                  style={{
                    borderRadius: 10,
                    background: 'var(--st-card-subtle)',
                    aspectRatio: '16 / 9',
                    display: 'grid',
                    placeItems: 'center',
                    color: 'var(--st-ink-3)',
                    fontSize: 12,
                  }}
                >
                  {isZh ? '正在切换截图预览…' : 'Loading frames…'}
                </div>
              ) : (() => {
                const preview = activeScrubFrame ?? data.frames[data.frames.length - 1]!;
                return (
                  <div
                    style={{
                      position: 'relative',
                      borderRadius: 10,
                      overflow: 'hidden',
                      background: '#0d0d10',
                      aspectRatio: '16 / 9',
                      cursor: 'zoom-in',
                    }}
                    onClick={() => {
                      if (isStalePlaceholder) return;
                      const idx = data.frames.findIndex((x) => x.id === preview.id);
                      onOpenLightbox(data.frames, idx >= 0 ? idx : 0);
                    }}
                  >
                    <img
                      src={srThumbUrl(preview.id, preview.fileRev, preview.relPath)}
                      alt=""
                      className="st-sensitive"
                      style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
                    />
                    <span
                      className="cn-numeric"
                      style={{
                        position: 'absolute',
                        right: 8,
                        bottom: 8,
                        padding: '3px 8px',
                        borderRadius: 999,
                        background: 'rgba(0,0,0,0.68)',
                        color: '#fff',
                        fontSize: 11,
                      }}
                    >
                      {formatClock(preview.tsMs)}
                    </span>
                  </div>
                );
              })()}
            </div>
          )}
        </article>
      </section>

      {/* 截图库网格（点击默认进纯大图 Lightbox；支持按收藏筛选与角标标星） */}
      {data.frames.length > 0 && (
        <section className="st-card">
          <div className="st-card__head">
            <h3 className="st-card__title">{isZh ? '截图库' : 'Captured Frames'}</h3>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                className={`st-pill-btn${starredOnly ? ' st-pill-btn--primary' : ''}`}
                style={{ height: 24, padding: '0 9px', fontSize: 11.5 }}
                onClick={() => setStarredOnly((v) => !v)}
              >
                <Star size={11} fill={starredOnly ? 'currentColor' : 'none'} />
                <span>
                  {isZh
                    ? starredCount > 0
                      ? `仅收藏 (${starredCount})`
                      : '仅收藏'
                    : starredCount > 0
                      ? `Starred (${starredCount})`
                      : 'Starred'}
                </span>
              </button>
              <span className="st-card__meta cn-numeric">{visibleFrames.length}</span>
            </div>
          </div>
          {visibleFrames.length === 0 ? (
            <div className="st-empty" style={{ padding: '24px 12px' }}>
              <span className="st-empty__sub">
                {isZh ? '当前时段暂无已收藏的截图' : 'No starred frames in this range'}
              </span>
              <button type="button" className="st-pill-btn" onClick={() => setStarredOnly(false)}>
                <span>{isZh ? '查看全部截图' : 'Show all frames'}</span>
              </button>
            </div>
          ) : (
            <>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
                gap: 10,
                contentVisibility: 'auto',
              }}
            >
              {visibleFrames.slice(0, visibleLimit).map((f, idx) => (
                <div
                  key={f.id}
                  role="button"
                  tabIndex={isStalePlaceholder ? -1 : 0}
                  aria-disabled={isStalePlaceholder}
                  className="st-frame-tile"
                  onClick={() => {
                    if (isStalePlaceholder) return;
                    onOpenLightbox(visibleFrames, idx);
                  }}
                  onKeyDown={(e) => {
                    if (isStalePlaceholder) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onOpenLightbox(visibleFrames, idx);
                    }
                  }}
                  style={{
                    position: 'relative',
                    borderRadius: 10,
                    overflow: 'hidden',
                    background: 'var(--st-card-subtle)',
                    boxShadow: 'var(--st-shadow-card)',
                    textAlign: 'left',
                    padding: 0,
                    cursor: isStalePlaceholder ? 'default' : 'zoom-in',
                    opacity: isStalePlaceholder ? 0.55 : 1,
                    pointerEvents: isStalePlaceholder ? 'none' : undefined,
                  }}
                >
                  <img
                    src={srThumbUrl(f.id, f.fileRev, f.relPath)}
                    alt=""
                    loading="lazy"
                    className="st-sensitive"
                    style={{ width: '100%', aspectRatio: '16 / 10', objectFit: 'cover', display: 'block' }}
                  />
                  <button
                    type="button"
                    disabled={isStalePlaceholder}
                    className={`st-frame-star${f.starred ? ' is-on' : ''}`}
                    aria-label={f.starred ? (isZh ? '取消收藏' : 'Unstar') : isZh ? '收藏' : 'Star'}
                    title={f.starred ? (isZh ? '取消收藏' : 'Unstar') : isZh ? '标星收藏' : 'Star frame'}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (isStalePlaceholder) return;
                      const next = !f.starred;
                      void screenRecord
                        .toggleFrameStar(f.id, next)
                        .then(() => {
                          void qc.invalidateQueries({ queryKey: ['sr-app-detail', appId] });
                          void qc.invalidateQueries({ queryKey: ['sr-storage-overview'] });
                          void qc.invalidateQueries({ queryKey: ['sr-favorites'] });
                        })
                        .catch(notify.error);
                    }}
                  >
                    <Star size={12} fill={f.starred ? 'currentColor' : 'none'} />
                  </button>
                  <div
                    style={{
                      padding: '6px 8px',
                      display: 'flex',
                      justifyContent: 'space-between',
                      fontSize: 11,
                      color: 'var(--st-ink-2)',
                    }}
                  >
                    <span className="cn-truncate st-sensitive">{f.subwindowName || app.displayName}</span>
                    <span className="cn-numeric" style={{ color: 'var(--st-ink-3)', marginLeft: 6 }}>
                      {formatClock(f.tsMs)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
            {(visibleFrames.length > visibleLimit || rangeTotalFrames > data.frames.length) && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  marginTop: 12,
                  flexWrap: 'wrap',
                }}
              >
                <span className="cn-numeric" style={{ fontSize: 11.5, color: 'var(--st-ink-3)' }}>
                  {rangeTotalFrames > data.frames.length
                    ? isZh
                      ? `当前范围共 ${rangeTotalFrames} 帧（详情页最多展示最近 ${data.frames.length} 帧，完整历史可在「时间线」分页查看）`
                      : `${rangeTotalFrames} frames in range (showing latest ${data.frames.length}; browse full history in Timeline)`
                    : isZh
                      ? `已展示 ${Math.min(visibleLimit, visibleFrames.length)} / ${visibleFrames.length} 帧`
                      : `Showing ${Math.min(visibleLimit, visibleFrames.length)} / ${visibleFrames.length} frames`}
                </span>
                {visibleFrames.length > visibleLimit && (
                  <button
                    type="button"
                    className="st-pill-btn"
                    onClick={() => setVisibleLimit((v) => v + 48)}
                  >
                    <span>
                      {isZh
                        ? `加载更多（剩余 ${visibleFrames.length - visibleLimit} 帧）`
                        : `Load more (${visibleFrames.length - visibleLimit} remaining)`}
                    </span>
                  </button>
                )}
              </div>
            )}
            </>
          )}
        </section>
      )}
    </div>
  );
}
