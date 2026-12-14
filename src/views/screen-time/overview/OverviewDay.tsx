import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, ExternalLink, EyeOff, Plus, Tag } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { assetUrl } from '@/lib/platform';
import { useSettings } from '@/lib/settings';
import type { DayOverview, ScreenStage, SrFrameItem } from '@/lib/types';
import { AnimatedValue } from '@/ui/controls';
import { ContextMenu, type MenuItemSpec, notify } from '@/ui/overlays';

import {
  fallbackColorForName,
  formatBytes,
  formatDuration,
  formatDurationLong,
  formatSignedDeltaMs,
  stageColorVar,
} from '../format';
import { ReplayCard } from '../replay/ReplayCard';
import { ScreenTimeSegmented } from '../ScreenTimeSegmented';
import { useScreenTime } from '../useScreenTimeState';
import { AppCapsuleRingCard } from './AppCapsuleRingCard';
import { AppToyboxFooter, type ToyboxAppItem } from './AppToyboxFooter';
import { FlowStagesCard } from './FlowStagesCard';

const FOLD_BRIEF_KEY = 'clipflow.screenTime.foldBrief.v1';

function loadFoldBrief(): boolean {
  try {
    const raw = localStorage.getItem(FOLD_BRIEF_KEY);
    if (raw === 'false') return false;
  } catch {
    // ignore
  }
  return true;
}

export function OverviewDay({
  onSelectApp,
  onOpenLightbox,
}: {
  onSelectApp?: (appId: number) => void;
  onOpenLightbox?: (frames: SrFrameItem[], index: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();
  const settings = useSettings();

  const [foldBrief, setFoldBriefState] = useState<boolean>(loadFoldBrief);
  const [rightTab, setRightTab] = useState<'apps' | 'projects'>('apps');
  const [showColdSkeleton, setShowColdSkeleton] = useState(false);

  const toggleFoldBrief = () => {
    setFoldBriefState((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(FOLD_BRIEF_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const { data, isLoading } = useQuery({
    queryKey: ['sr-day', st.dayKey],
    queryFn: () => screenRecord.dayOverview(st.dayKey),
    refetchInterval: 20_000,
    placeholderData: keepPreviousData,
  });

  const { data: dayFrames = [] } = useQuery({
    queryKey: ['sr-day-frames', st.dayKey],
    queryFn: () => screenRecord.replayFrames(st.dayKey, 1, null),
    staleTime: 25_000,
    placeholderData: keepPreviousData,
  });

  // 仅首次冷加载超过 150ms 显示静默骨架，杜绝切日闪白与孤零零的「…」
  useEffect(() => {
    if (!isLoading || data) {
      setShowColdSkeleton(false);
      return;
    }
    const timer = window.setTimeout(() => setShowColdSkeleton(true), 150);
    return () => window.clearTimeout(timer);
  }, [isLoading, data]);

  const focusGoalMs = (settings?.screenRecord?.dailyFocusGoalMins ?? 240) * 60_000;

  const visibleSessions = useMemo(() => {
    const list = data?.sessions ?? [];
    const q = st.searchQuery.trim().toLowerCase();
    return list.filter((s) => {
      if (foldBrief && s.briefGlance) return false;
      if (!q) return true;
      return (
        s.appName.toLowerCase().includes(q) ||
        s.subwindowName.toLowerCase().includes(q) ||
        (s.domain ?? '').toLowerCase().includes(q) ||
        (s.projectName ?? '').toLowerCase().includes(q)
      );
    });
  }, [data?.sessions, foldBrief, st.searchQuery]);

  const hasProjects = (data?.projects.length ?? 0) > 0;
  const effectiveRightTab = hasProjects ? rightTab : 'apps';

  const toyboxApps = useMemo<ToyboxAppItem[]>(() => {
    if (!data) return [];
    const byId = new Map<number, ToyboxAppItem>();
    for (const a of data.topApps) {
      if (a.durationMs <= 0) continue;
      byId.set(a.appId, {
        appId: a.appId,
        name: a.displayName,
        iconRelPath: a.iconRelPath,
        dominantColor: a.dominantColor,
        stage: a.stage,
        durationMs: a.durationMs,
      });
    }
    // 补全未进 TopApps 截断列表的其余当日活跃应用
    const extraByKey = new Map<string, ToyboxAppItem>();
    for (const s of data.sessions) {
      if (s.stage === 'away' || s.durationMs <= 0) continue;
      if (s.appId !== null && byId.has(s.appId)) continue;
      const key = s.appId !== null ? `id-${s.appId}` : `name-${s.appName}`;
      const prev = extraByKey.get(key);
      if (prev) {
        prev.durationMs += s.durationMs;
      } else {
        extraByKey.set(key, {
          appId: s.appId ?? 0,
          name: s.appName,
          iconRelPath: s.appIcon ?? null,
          dominantColor: s.appColor ?? null,
          stage: s.stage,
          durationMs: s.durationMs,
        });
      }
    }
    return [...byId.values(), ...extraByKey.values()];
  }, [data]);

  const rightTabOptions = useMemo<{ value: 'apps' | 'projects'; label: string }[]>(
    () => [
      { value: 'apps', label: isZh ? '应用' : 'Apps' },
      { value: 'projects', label: isZh ? '项目' : 'Projects' },
    ],
    [isZh],
  );

  if (isLoading && !data) {
    if (!showColdSkeleton) return null;
    return (
      <div className="st-skel-stack" aria-busy="true" aria-label={isZh ? '加载中' : 'Loading'}>
        <div className="st-day-hero-grid">
          <div className="st-card st-skel-card" style={{ height: 184 }} />
          <div className="st-card st-skel-card" style={{ height: 184 }} />
        </div>
        <div className="st-card st-skel-card" style={{ height: 292 }} />
        <div className="st-card st-skel-card" style={{ height: 112 }} />
      </div>
    );
  }

  const activeMs = data?.totals.activeMs ?? 0;
  const flowMs = data?.totals.flowMs ?? 0;
  const createMs = data?.totals.createMs ?? 0;
  const focusMs = flowMs + createMs;
  const dayDelta = activeMs - (data?.prevDayActiveMs ?? 0);

  // 三环百分比（外环：专注达成目标；中环：深度专注占比；内环：常规工作占比）
  const rOuter = Math.min(1, focusMs / Math.max(1, focusGoalMs));
  const rMid = activeMs > 0 ? Math.min(1, flowMs / activeMs) : 0;
  const rInner = activeMs > 0 ? Math.min(1, createMs / activeMs) : 0;

  if (!data || (activeMs === 0 && data.sessions.length === 0)) {
    return (
      <div className="st-card st-empty">
        <TripleRings outer={0} mid={0} inner={0} />
        <h3 className="st-empty__title">{t('screenTime.overview.noDataTitle')}</h3>
        <p className="st-empty__sub">{t('screenTime.overview.noDataSub')}</p>
        <button
          type="button"
          className="st-pill-btn st-pill-btn--primary"
          onClick={() => st.setManualOpen(true)}
        >
          <Plus size={14} />
          <span>{t('screenTime.overview.manualEntryBtn')}</span>
        </button>
      </div>
    );
  }

  const maxDriftMs = Math.max(1, ...data.driftTriggers.map((d) => d.totalDistractMs));

  const buildAppMenuItems = (app: DayOverview['topApps'][number]): MenuItemSpec[] => {
    const stages: Exclude<ScreenStage, 'away'>[] = ['flow', 'create', 'browse', 'distract'];
    const items: MenuItemSpec[] = [];
    if (onSelectApp) {
      items.push({
        label: isZh ? '查看应用详情' : 'View App Details',
        icon: ExternalLink,
        onSelect: () => onSelectApp(app.appId),
      });
    }
    items.push({
      label: isZh ? '更改默认分类' : 'Default Category',
      icon: Tag,
      submenu: stages.map((sg) => ({
        label: t(`screenTime.stages.${sg}`),
        selected: app.stage === sg,
        onSelect: () => {
          void screenRecord
            .updateApp({ appId: app.appId, defaultStage: sg })
            .then(() => {
              void qc.invalidateQueries({ queryKey: ['sr-day'] });
              void qc.invalidateQueries({ queryKey: ['sr-sidebar'] });
              void qc.invalidateQueries({ queryKey: ['sr-apps'] });
              notify.success(
                isZh ? `已将「${app.displayName}」归类为${t(`screenTime.stages.${sg}`)}` : `Updated ${app.displayName}`,
              );
            })
            .catch(notify.error);
        },
      })),
    });
    items.push({ separator: true });
    items.push({
      label: isZh ? '设为仅计时不截屏' : 'Track Time Only (No Capture)',
      icon: EyeOff,
      onSelect: () => {
        void screenRecord
          .updateApp({ appId: app.appId, privacyMode: 'track_only' })
          .then(() => {
            void qc.invalidateQueries({ queryKey: ['sr-apps'] });
            notify.success(
              isZh ? `已对「${app.displayName}」关闭视觉抓帧` : `Disabled capture for ${app.displayName}`,
            );
          })
          .catch(notify.error);
      },
    });
    return items;
  };

  return (
    <>
      {/* Row 1：双栏高呼吸感核心区（保留独立三环卡 + 常用应用/项目卡） */}
      <section className="st-day-hero-grid">
        {/* 左卡：独立三环 + 全局唯一主总时长 + 专注目标达成进度 */}
        <article className="st-card st-rings-card st-rings-card--spacious">
          <TripleRings outer={rOuter} mid={rMid} inner={rInner} />
          <div className="st-rings-hero">
            <span className="st-kpi-tile__label">{t('screenTime.overview.activeTime')}</span>
            <div className="st-hero-value cn-numeric">
              <AnimatedValue value={formatDurationLong(activeMs, i18n.language)} variant="pop" />
            </div>
            <span className={`st-delta-chip cn-numeric${dayDelta < 0 ? ' is-down' : ''}`}>
              {formatSignedDeltaMs(dayDelta)} {t('screenTime.overview.vsYesterday')}
            </span>

            <div className="st-rings-goal">
              <div className="st-rings-goal__head">
                <span>
                  {t('screenTime.overview.focusRatio')}{' '}
                  <strong className="cn-numeric" style={{ color: 'var(--st-ink)' }}>
                    {Math.round(data.focusPct)}%
                  </strong>
                </span>
                <span className="cn-numeric">
                  {formatDuration(focusMs)} / {formatDuration(focusGoalMs)}
                </span>
              </div>
              <div className="st-mini-meter">
                <span
                  style={{
                    width: `${Math.min(100, Math.round(rOuter * 100))}%`,
                    background: 'var(--st-accent)',
                  }}
                />
              </div>
            </div>
          </div>
        </article>

        {/* 右卡：常用应用 Top 5 / 项目分布轻切换（支持右键菜单） */}
        <article className="st-card">
          <div className="st-card__head">
            <h3 className="st-card__title">
              {effectiveRightTab === 'apps'
                ? t('screenTime.overview.topApps')
                : t('screenTime.overview.projectMix')}
            </h3>
            {hasProjects ? (
              <ScreenTimeSegmented
                options={rightTabOptions}
                value={effectiveRightTab}
                onChange={setRightTab}
              />
            ) : (
              <span className="st-card__meta cn-numeric">{data.topApps.length}</span>
            )}
          </div>

          {effectiveRightTab === 'apps' ? (
            <div className="st-app-list">
              {data.topApps.slice(0, 5).map((app) => {
                const iconSrc = assetUrl(app.iconRelPath);
                const color = app.dominantColor || fallbackColorForName(app.displayName);
                return (
                  <ContextMenu key={app.appId} items={buildAppMenuItems(app)}>
                    <div
                      className="st-app-row"
                      style={onSelectApp ? { cursor: 'pointer' } : undefined}
                      onClick={onSelectApp ? () => onSelectApp(app.appId) : undefined}
                    >
                      <div className="st-app-icon" style={{ background: iconSrc ? 'transparent' : color }}>
                        {iconSrc ? (
                          <img src={iconSrc} alt="" decoding="async" />
                        ) : (
                          app.displayName.slice(0, 1).toUpperCase()
                        )}
                      </div>
                      <div className="st-app-bar-col">
                        <div className="st-app-bar-head">
                          <span className="st-app-name st-sensitive">{app.displayName}</span>
                          <span className="st-app-dur cn-numeric">
                            {formatDuration(app.durationMs)}
                            <span style={{ color: 'var(--st-ink-3)', marginLeft: 4, fontSize: 10.5 }}>
                              {Math.round(app.sharePct)}%
                            </span>
                          </span>
                        </div>
                        <div className="st-bar-track">
                          <div
                            className="st-bar-fill"
                            style={{ width: `${Math.max(3, app.sharePct)}%`, background: stageColorVar(app.stage) }}
                          />
                        </div>
                      </div>
                    </div>
                  </ContextMenu>
                );
              })}
            </div>
          ) : (
            <div className="st-app-list">
              <div className="st-today-bar__track" style={{ height: 7, marginBottom: 4 }}>
                {data.projects.slice(0, 6).map((p) => {
                  const pct = activeMs > 0 ? Math.max(2, (p.durationMs / activeMs) * 100) : 0;
                  return (
                    <span
                      key={p.projectId}
                      className="st-today-bar__seg"
                      style={{ width: `${pct}%`, background: p.color }}
                      data-tip={`${p.name} · ${formatDuration(p.durationMs)}`}
                    />
                  );
                })}
              </div>
              {data.projects.slice(0, 5).map((p) => {
                const pct = activeMs > 0 ? Math.round((p.durationMs / activeMs) * 100) : 0;
                return (
                  <button
                    key={p.projectId}
                    type="button"
                    className="st-app-row"
                    style={{ textAlign: 'left', width: '100%' }}
                    onClick={() => {
                      st.setSelectedProjectId(p.projectId);
                      st.navigate('activities');
                    }}
                  >
                    <span className="st-project-dot" style={{ background: p.color, width: 10, height: 10 }} />
                    <div className="st-app-bar-col">
                      <div className="st-app-bar-head">
                        <span className="st-app-name st-sensitive">{p.name}</span>
                        <span className="st-app-dur cn-numeric">
                          {formatDuration(p.durationMs)}
                          <span style={{ color: 'var(--st-ink-3)', marginLeft: 4, fontSize: 10.5 }}>
                            {pct}%
                          </span>
                        </span>
                      </div>
                      <div className="st-bar-track">
                        <div
                          className="st-bar-fill"
                          style={{ width: `${Math.max(3, pct)}%`, background: p.color }}
                        />
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </article>
      </section>

      {/* Row 2：「活动分期 ｜ 分时分布」主可视化卡（自定义范围浮层 + 画布拖选缩放 + 原地读数） */}
      <FlowStagesCard
        data={data}
        dayKey={st.dayKey}
        visibleSessions={visibleSessions}
        dayFrames={dayFrames}
        foldBrief={foldBrief}
        onToggleFoldBrief={toggleFoldBrief}
        onSelectApp={onSelectApp}
        onOpenLightbox={onOpenLightbox}
      />

      {/* Row 3：左交互式胶囊应用环 × 右核心节奏指标与常见中断 */}
      <section className="st-day-ring-row">
        <AppCapsuleRingCard
          title={isZh ? '应用分布' : 'App Breakdown'}
          periodCaption={isZh ? '今日总计' : 'Today'}
          apps={toyboxApps}
          totalMs={data.totals.activeMs}
          onSelectApp={onSelectApp}
        />

        <article className="st-card st-day-insights">
          <div className="st-day-insights__metrics">
            <div className="st-insight-metric">
              <span className="st-kpi-tile__label">{t('screenTime.overview.deepStreak')}</span>
              <strong className="st-insight-metric__val cn-numeric">
                {formatDuration(data.deepStreakMs)}
              </strong>
              <span className="st-kpi-tile__sub cn-numeric">
                {data.peakHour !== null ? `${isZh ? '峰值' : 'Peak'} ${String(data.peakHour).padStart(2, '0')}:00` : '—'}
              </span>
            </div>

            <div className="st-insight-metric">
              <span className="st-kpi-tile__label">{t('screenTime.overview.switches')}</span>
              <strong className="st-insight-metric__val cn-numeric">
                {data.switchesPerHour.toFixed(1)}
                <span className="st-insight-metric__unit">{t('screenTime.overview.switchesPerHour')}</span>
              </strong>
              <span className="st-kpi-tile__sub cn-numeric">
                {data.switchCount} · {t('screenTime.overview.briefCount', { count: data.briefGlanceCount })}
              </span>
            </div>

            <div className="st-insight-metric">
              <span className="st-kpi-tile__label">{t('screenTime.overview.keystrokes')}</span>
              <strong className="st-insight-metric__val cn-numeric">
                {data.totalKeystrokes.toLocaleString()}
              </strong>
              <span className="st-kpi-tile__sub cn-numeric">
                {data.frameCount > 0
                  ? `${data.frameCount} ${isZh ? '帧' : 'frames'} · ${formatBytes(data.frameBytes)}`
                  : t('screenTime.overview.frames')}
              </span>
            </div>
          </div>

          <div className="st-day-insights__drift">
            <div className="st-card__head">
              <h3 className="st-card__title">{t('screenTime.overview.driftDiagnosis')}</h3>
              {data.driftTriggers.length > 0 && (
                <span className="st-card__meta cn-numeric">{data.driftTriggers.length}</span>
              )}
            </div>
            {data.driftTriggers.length === 0 ? (
              <div className="st-day-insights__empty">{t('screenTime.overview.noDriftYet')}</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {data.driftTriggers.slice(0, 3).map((d, idx) => {
                  const pct = Math.max(8, Math.round((d.totalDistractMs / maxDriftMs) * 100));
                  return (
                    <div
                      key={`${d.fromApp}-${d.toApp}-${idx}`}
                      className="st-drift-row st-drift-row--bar"
                    >
                      <span
                        className="st-drift-row__fill"
                        style={{ width: `${pct}%` }}
                        aria-hidden="true"
                      />
                      <span className="st-sensitive cn-truncate" style={{ color: 'var(--st-flow)', position: 'relative' }}>
                        {d.fromApp}
                      </span>
                      <ArrowRight size={12.5} style={{ flex: 'none', color: 'var(--st-ink-3)', position: 'relative' }} />
                      <span className="st-sensitive cn-truncate" style={{ color: 'var(--st-distract)', position: 'relative' }}>
                        {d.toApp}
                      </span>
                      <span
                        className="cn-numeric"
                        style={{ marginLeft: 'auto', color: 'var(--st-ink-2)', whiteSpace: 'nowrap', position: 'relative' }}
                      >
                        {d.count}× · {formatDuration(d.totalDistractMs)}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </article>
      </section>

      {/* Row 4：今日回放（默认折叠成单行轻条，点击制作后平滑展开） */}
      <ReplayCard
        compact
        frameCount={data.frameCount}
        endDayKey={st.dayKey}
        title={isZh ? '今日回放' : 'Day Replay'}
        onInspectFrame={(frame, all) => {
          const idx = all.findIndex((f) => f.id === frame.id);
          onOpenLightbox?.(all, Math.max(0, idx));
        }}
      />

      {/* 底栏：100% 全宽沉浸式应用积木池 */}
      <AppToyboxFooter
        apps={toyboxApps}
        totalMs={data.totals.activeMs}
        periodLabel={isZh ? '今日' : 'Today'}
        resetKey={`day-${st.dayKey}`}
        onSelectApp={onSelectApp}
      />
    </>
  );
}

function TripleRings({ outer, mid, inner }: { outer: number; mid: number; inner: number }) {
  const rings = [
    { r: 50, pct: outer, color: 'var(--st-flow)' },
    { r: 37, pct: mid, color: 'var(--st-create)' },
    { r: 24, pct: inner, color: 'var(--st-good)' },
  ];
  return (
    <svg width="120" height="120" viewBox="0 0 120 120" aria-hidden="true">
      {rings.map((ring, idx) => {
        const c = 2 * Math.PI * ring.r;
        const offset = c * (1 - Math.max(0, Math.min(1, ring.pct)));
        return (
          <g key={idx} transform="rotate(-90 60 60)">
            <circle
              cx="60"
              cy="60"
              r={ring.r}
              fill="none"
              stroke={ring.color}
              strokeOpacity="0.16"
              strokeWidth="10"
            />
            <circle
              cx="60"
              cy="60"
              r={ring.r}
              fill="none"
              stroke={ring.color}
              strokeWidth="10"
              strokeLinecap="round"
              strokeDasharray={c}
              strokeDashoffset={offset}
              style={{ transition: 'stroke-dashoffset 420ms cubic-bezier(0.22, 1, 0.36, 1)' }}
            />
          </g>
        );
      })}
    </svg>
  );
}
