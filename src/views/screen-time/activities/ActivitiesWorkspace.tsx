// Chronoid 风格「跨应用项目构成条 × 四维拆解清单 (网站/应用/路径/关键词) × 比例垂直时间轴 & 日历并排 / Drifty 4 分钟流图」工作台。
// 严格对齐设计稿 §5.1 / §5.2 / §5.3：
// - 左侧选中项目时展开跨应用项目投入构成条（VS Code 68% · Terminal 18% · ...），平时展示项目快选胶囊
// - 单击四维行联动高亮右侧时间轴/流图；展开箭头内联查看子窗口；右键（Portal 菜单）支持归类分期或归入项目并建规则
// - 窄屏（< 1040px）自动降级为单列四维分段切换（网站 | 应用 | 路径 | 关键词）
// - Drifty 4 分钟流图右侧紧邻同步聚合小时主块活动卡，悬停实时读数，点击查看该时刻画面

import { useQuery } from '@tanstack/react-query';
import {
  ChevronDown,
  ChevronRight,
  FolderKanban,
  FolderPlus,
  Globe,
  Hash,
  MoreHorizontal,
  Plus,
  Search,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useFluidPresence } from '@/lib/fluidSpring';
import { screenRecord } from '@/lib/ipc';
import { assetUrl } from '@/lib/platform';
import type { ScreenStage, SrFrameItem, SrSessionItem } from '@/lib/types';
import { notify } from '@/ui/overlays';

import {
  fallbackColorForName,
  formatDuration,
  stageColorVar,
  stageSoftVar,
} from '../format';
import { ScreenTimeSegmented } from '../ScreenTimeSegmented';
import { useScreenTime } from '../useScreenTimeState';
import { ProportionalVerticalTimeline } from './ProportionalVerticalTimeline';

type StreamMode = 'timeline' | 'stream4m';
type FacetTab = 'sites' | 'apps' | 'paths' | 'keywords';

interface FacetSubEntry {
  label: string;
  durationMs: number;
}

interface FacetRow {
  key: string;
  label: string;
  durationMs: number;
  stage: ScreenStage;
  matchKind: 'domain' | 'app' | 'path' | 'keyword';
  pattern: string;
  sessionIds: number[];
  subEntries: FacetSubEntry[];
  iconRelPath?: string | null;
  accentColor?: string | null;
  appId?: number | null;
}

type ContextTarget =
  | { kind: 'session'; x: number; y: number; session: SrSessionItem }
  | { kind: 'facet'; x: number; y: number; row: FacetRow };

const STAGES = ['flow', 'create', 'browse', 'distract'] as const;

export function ActivitiesWorkspace({
  onSelectApp,
  onOpenLightbox,
}: {
  onSelectApp?: (appId: number) => void;
  onOpenLightbox?: (frames: SrFrameItem[], index: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();

  const [streamMode, setStreamMode] = useState<StreamMode>('timeline');
  const [narrowFacet, setNarrowFacet] = useState<FacetTab>('apps');
  const [inlineQuery, setInlineQuery] = useState('');
  const [onlyUnassigned, setOnlyUnassigned] = useState(false);
  const [activeFacet, setActiveFacet] = useState<{
    key: string;
    label: string;
    matchKind: FacetRow['matchKind'];
    sessionIds: Set<number>;
  } | null>(null);
  const [selectedSession, setSelectedSession] = useState<SrSessionItem | null>(null);
  const [ctxMenu, setCtxMenu] = useState<ContextTarget | null>(null);
  const ctxMenuPresence = useFluidPresence(Boolean(ctxMenu), 120);
  const lastCtxMenuRef = useRef<ContextTarget | null>(null);
  if (ctxMenu) lastCtxMenuRef.current = ctxMenu;
  const shownCtxMenu = ctxMenu ?? lastCtxMenuRef.current;
  const [hoveredSlot, setHoveredSlot] = useState<{
    hour: number;
    slotIdx: number;
    stage: ScreenStage | null;
    appName: string | null;
    title: string | null;
  } | null>(null);

  const { data } = useQuery({
    queryKey: ['sr-day', st.dayKey],
    queryFn: () => screenRecord.dayOverview(st.dayKey),
  });

  // 关闭右键菜单
  useEffect(() => {
    if (!ctxMenu) return;
    const onClose = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setCtxMenu(null);
      }
    };
    window.addEventListener('click', onClose);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('click', onClose);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [ctxMenu]);

  // 切换日期或项目时清除旧联动焦点
  useEffect(() => {
    setActiveFacet(null);
    setSelectedSession(null);
  }, [st.dayKey, st.selectedProjectId]);

  const projects = useMemo(() => st.sidebarSummary?.projects ?? [], [st.sidebarSummary?.projects]);
  const selectedProject = useMemo(
    () => (st.selectedProjectId ? projects.find((p) => p.id === st.selectedProjectId) ?? null : null),
    [projects, st.selectedProjectId],
  );

  const unassignedCount = useMemo(
    () => (data?.sessions ?? []).filter((s) => s.stage !== 'away' && !s.projectId).length,
    [data?.sessions],
  );

  const sessions = useMemo(() => {
    const q = (inlineQuery.trim() || st.searchQuery.trim()).toLowerCase();
    return (data?.sessions ?? []).filter((s) => {
      if (st.selectedProjectId && s.projectId !== st.selectedProjectId) return false;
      if (onlyUnassigned && (s.projectId !== null || s.stage === 'away')) return false;
      if (!q) return true;
      return (
        s.appName.toLowerCase().includes(q) ||
        s.subwindowName.toLowerCase().includes(q) ||
        (s.domain ?? '').toLowerCase().includes(q) ||
        (s.filePath ?? '').toLowerCase().includes(q) ||
        (s.gitRepo ?? '').toLowerCase().includes(q) ||
        (s.projectName ?? '').toLowerCase().includes(q)
      );
    });
  }, [data?.sessions, inlineQuery, st.searchQuery, st.selectedProjectId, onlyUnassigned]);

  // 顶部可视化分期占比条汇总
  const stageTotals = useMemo(() => {
    const sums = { flow: 0, create: 0, browse: 0, distract: 0 };
    for (const s of sessions) {
      if (s.stage === 'flow' || s.stage === 'create' || s.stage === 'browse' || s.stage === 'distract') {
        sums[s.stage] += s.durationMs;
      }
    }
    const total = sums.flow + sums.create + sums.browse + sums.distract;
    return { ...sums, total };
  }, [sessions]);

  // §5.1 跨应用项目构成条（选中项目时按应用拆解；未选中时汇总当日活跃项目快选胶囊）
  const projectComposition = useMemo(() => {
    if (!selectedProject) return null;
    const byApp = new Map<
      string,
      { appId: number | null; name: string; icon: string | null; color: string; ms: number; repos: Set<string> }
    >();
    let totalMs = 0;
    for (const s of sessions) {
      if (s.stage === 'away') continue;
      totalMs += s.durationMs;
      const key = s.exeKey || s.appName;
      const cur = byApp.get(key) ?? {
        appId: s.appId,
        name: s.appName,
        icon: s.appIcon,
        color: s.appColor || fallbackColorForName(s.appName),
        ms: 0,
        repos: new Set<string>(),
      };
      cur.ms += s.durationMs;
      if (s.gitRepo) cur.repos.add(s.gitRepo);
      byApp.set(key, cur);
    }
    const apps = Array.from(byApp.values())
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 6)
      .map((a) => ({
        ...a,
        pct: totalMs > 0 ? Math.max(1, Math.round((a.ms / totalMs) * 100)) : 0,
      }));
    const repos = Array.from(new Set(apps.flatMap((a) => Array.from(a.repos)))).slice(0, 2);
    return { totalMs, apps, repos };
  }, [selectedProject, sessions]);

  const activeProjectPills = useMemo(() => {
    const map = new Map<string, { id: string; name: string; color: string; ms: number }>();
    for (const s of data?.sessions ?? []) {
      if (!s.projectId || s.stage === 'away') continue;
      const cur = map.get(s.projectId) ?? {
        id: s.projectId,
        name: s.projectName || s.projectId,
        color: s.projectColor || 'var(--st-flow)',
        ms: 0,
      };
      cur.ms += s.durationMs;
      map.set(s.projectId, cur);
    }
    return Array.from(map.values()).sort((a, b) => b.ms - a.ms).slice(0, 6);
  }, [data?.sessions]);

  // Chronoid 2×2 四维清单实时聚合：Websites / Applications / Paths / Keywords（含 sessionIds 与可展开子明细）
  const facets = useMemo(() => {
    const sites = new Map<string, FacetRow & { subMap: Map<string, number> }>();
    const apps = new Map<string, FacetRow & { subMap: Map<string, number> }>();
    const paths = new Map<string, FacetRow & { subMap: Map<string, number> }>();
    const keywords = new Map<string, FacetRow & { subMap: Map<string, number> }>();

    const touch = (
      map: Map<string, FacetRow & { subMap: Map<string, number> }>,
      key: string,
      init: Omit<FacetRow, 'sessionIds' | 'subEntries'>,
      sessionId: number,
      subLabel: string,
      durMs: number,
    ) => {
      const cur = map.get(key) ?? {
        ...init,
        sessionIds: [],
        subEntries: [],
        subMap: new Map<string, number>(),
      };
      cur.durationMs += durMs;
      cur.sessionIds.push(sessionId);
      if (subLabel && subLabel !== init.label) {
        cur.subMap.set(subLabel, (cur.subMap.get(subLabel) ?? 0) + durMs);
      }
      map.set(key, cur);
    };

    for (const s of sessions) {
      if (s.stage === 'away') continue;
      const sub = s.subwindowName || s.manualNote || s.appName;

      if (s.domain) {
        touch(
          sites,
          s.domain,
          {
            key: s.domain,
            label: s.domain,
            durationMs: 0,
            stage: s.stage,
            matchKind: 'domain',
            pattern: s.domain,
          },
          s.id,
          sub,
          s.durationMs,
        );
      }

      if (s.exeKey) {
        touch(
          apps,
          s.exeKey,
          {
            key: s.exeKey,
            label: s.appName,
            durationMs: 0,
            stage: s.stage,
            matchKind: 'app',
            pattern: s.exeKey,
            iconRelPath: s.appIcon,
            accentColor: s.appColor,
            appId: s.appId,
          },
          s.id,
          sub,
          s.durationMs,
        );
      }

      const pathKey = s.gitRepo || s.filePath;
      if (pathKey) {
        touch(
          paths,
          pathKey,
          {
            key: pathKey,
            label: pathKey,
            durationMs: 0,
            stage: s.stage,
            matchKind: 'path',
            pattern: pathKey,
          },
          s.id,
          s.appName,
          s.durationMs,
        );
      }

      const seenKw = new Set<string>();
      for (const raw of (s.subwindowName || '').split(/[\s\-·|/\\(),，。：:]+/)) {
        const tok = raw.trim();
        if (tok.length < 3 || tok.length > 24 || /^\d+$/.test(tok)) continue;
        const low = tok.toLowerCase();
        if (seenKw.has(low)) continue;
        seenKw.add(low);
        touch(
          keywords,
          low,
          {
            key: low,
            label: tok,
            durationMs: 0,
            stage: s.stage,
            matchKind: 'keyword',
            pattern: tok,
          },
          s.id,
          s.appName,
          s.durationMs,
        );
      }
    }

    const sortTop = (m: Map<string, FacetRow & { subMap: Map<string, number> }>): FacetRow[] =>
      Array.from(m.values())
        .sort((a, b) => b.durationMs - a.durationMs)
        .slice(0, 10)
        .map(({ subMap, ...rest }) => ({
          ...rest,
          subEntries: Array.from(subMap.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 4)
            .map(([label, durationMs]) => ({ label, durationMs })),
        }));

    return {
      sites: sortTop(sites),
      apps: sortTop(apps),
      paths: sortTop(paths),
      keywords: sortTop(keywords),
    };
  }, [sessions]);

  // §5.3 Drifty 4 分钟流图（每小时 15 格 × 活跃小时行 + 右侧同步聚合主块活动卡）
  const stream4mHours = useMemo(() => {
    if (!data) return [];
    const dayStart = data.dayStartMs;
    const rows: {
      hour: number;
      slots: {
        stage: ScreenStage | null;
        session: SrSessionItem | null;
        tsMs: number;
      }[];
      dominant: {
        appName: string;
        appIcon: string | null;
        appColor: string | null;
        stage: ScreenStage;
        durationMs: number;
        appId: number | null;
      } | null;
    }[] = [];

    for (let h = 0; h < 24; h++) {
      const slots: { stage: ScreenStage | null; session: SrSessionItem | null; tsMs: number }[] = [];
      let any = false;
      const appAgg = new Map<
        string,
        { appName: string; appIcon: string | null; appColor: string | null; stage: ScreenStage; durationMs: number; appId: number | null }
      >();

      for (let i = 0; i < 15; i++) {
        const t0 = dayStart + h * 3_600_000 + i * 240_000;
        const t1 = t0 + 240_000;
        let best: SrSessionItem | null = null;
        let bestMs = 0;
        for (const s of sessions) {
          const ov = Math.min(s.endMs, t1) - Math.max(s.startMs, t0);
          if (ov > bestMs) {
            bestMs = ov;
            best = s;
          }
          if (ov > 0 && s.stage !== 'away') {
            const k = s.exeKey || s.appName;
            const cur = appAgg.get(k) ?? {
              appName: s.appName,
              appIcon: s.appIcon,
              appColor: s.appColor,
              stage: s.stage,
              durationMs: 0,
              appId: s.appId,
            };
            cur.durationMs += ov;
            appAgg.set(k, cur);
          }
        }
        if (best) any = true;
        slots.push({ stage: best?.stage ?? null, session: best, tsMs: t0 });
      }
      if (any) {
        const dominant = Array.from(appAgg.values()).sort((a, b) => b.durationMs - a.durationMs)[0] ?? null;
        rows.push({ hour: h, slots, dominant });
      }
    }
    return rows;
  }, [data, sessions]);

  const modeOptions = useMemo<{ value: StreamMode; label: string }[]>(
    () => [
      { value: 'timeline', label: isZh ? '比例时间轴' : 'Timeline' },
      { value: 'stream4m', label: isZh ? '4分钟流图' : '4-Min Stream' },
    ],
    [isZh],
  );

  const narrowFacetOptions = useMemo<{ value: FacetTab; label: string }[]>(
    () => [
      { value: 'apps', label: isZh ? `应用 (${facets.apps.length})` : `Apps (${facets.apps.length})` },
      { value: 'sites', label: isZh ? `网站 (${facets.sites.length})` : `Sites (${facets.sites.length})` },
      { value: 'paths', label: isZh ? `路径 (${facets.paths.length})` : `Paths (${facets.paths.length})` },
      { value: 'keywords', label: isZh ? `关键词 (${facets.keywords.length})` : `Keywords (${facets.keywords.length})` },
    ],
    [isZh, facets.apps.length, facets.sites.length, facets.paths.length, facets.keywords.length],
  );

  const toggleFacetSelection = (row: FacetRow) => {
    setActiveFacet((cur) =>
      cur && cur.key === row.key && cur.matchKind === row.matchKind
        ? null
        : {
            key: row.key,
            label: row.label,
            matchKind: row.matchKind,
            sessionIds: new Set(row.sessionIds),
          },
    );
  };

  const applyContextStage = async (target: ContextTarget, targetStage: ScreenStage) => {
    setCtxMenu(null);
    try {
      if (target.kind === 'session') {
        const s = target.session;
        const kind = s.domain ? 'domain' : s.subwindowName ? 'title' : 'app';
        const pattern = (s.domain || s.subwindowName || s.exeKey).slice(0, 64);
        await screenRecord.reclassifySession(s.id, targetStage);
        if (pattern) {
          await screenRecord.createRule({
            matchKind: kind,
            pattern,
            targetStage,
            priority: 25,
            origin: 'context_menu',
          });
        }
      } else {
        await screenRecord.createRule({
          matchKind: target.row.matchKind,
          pattern: target.row.pattern,
          targetStage,
          priority: 30,
          origin: 'facet_menu',
        });
      }
      notify.success(
        isZh
          ? `已归类并保存规则 → ${t(`screenTime.stages.${targetStage}`)}`
          : `Classified & rule saved → ${targetStage}`,
      );
    } catch (err) {
      notify.error(err);
    }
  };

  const applyContextProject = async (target: ContextTarget, projectId: string, projectName: string) => {
    setCtxMenu(null);
    try {
      if (target.kind === 'session') {
        const s = target.session;
        const kind = s.gitRepo || s.filePath ? 'path' : s.domain ? 'domain' : s.subwindowName ? 'title' : 'app';
        const pattern = (s.gitRepo || s.filePath || s.domain || s.subwindowName || s.exeKey).slice(0, 80);
        await screenRecord.reclassifySession(s.id, null, projectId);
        if (pattern) {
          await screenRecord.createRule({
            matchKind: kind,
            pattern,
            targetProjectId: projectId,
            priority: 25,
            origin: 'context_menu',
          });
        }
      } else {
        await screenRecord.createRule({
          matchKind: target.row.matchKind,
          pattern: target.row.pattern,
          targetProjectId: projectId,
          priority: 30,
          origin: 'facet_menu',
        });
      }
      notify.success(
        isZh ? `已归入项目「${projectName}」并保存规则` : `Assigned to "${projectName}" & rule saved`,
      );
    } catch (err) {
      notify.error(err);
    }
  };

  const handleInspectSlotFrame = async (tsMs: number, session: SrSessionItem | null) => {
    if (session) setSelectedSession(session);
    if (!onOpenLightbox) return;
    try {
      const frames = await screenRecord.replayFrames(st.dayKey, 1, session?.appId ?? null);
      if (frames.length === 0) return;
      let nearestIdx = 0;
      let bestDiff = Infinity;
      frames.forEach((f, idx) => {
        const diff = Math.abs(f.tsMs - tsMs);
        if (diff < bestDiff) {
          bestDiff = diff;
          nearestIdx = idx;
        }
      });
      onOpenLightbox(frames, nearestIdx);
    } catch {
      // ignore
    }
  };

  const denom = Math.max(1, stageTotals.total);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* §5.1 顶部 Chronoid 总追踪时长 + 4 分期丝带 + 行内快搜 + 跨应用项目投入构成条 */}
      <section className="st-card" style={{ padding: '12px 16px', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
            <h3 className="st-card__title">
              {selectedProject ? selectedProject.name : isZh ? '全部活动' : 'All Activities'}
            </h3>
            <strong className="cn-numeric" style={{ fontSize: 17, letterSpacing: '-0.02em' }}>
              {formatDuration(stageTotals.total)}
            </strong>
            {selectedProject && (
              <button
                type="button"
                className="st-stage-chip"
                style={{ cursor: 'pointer', background: 'var(--st-hover)', color: 'var(--st-ink-2)' }}
                onClick={() => st.setSelectedProjectId(null)}
              >
                <span>{isZh ? '查看全部项目' : 'Clear project'}</span>
                <X size={11} />
              </button>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <label className="st-inline-search">
              <Search size={12} />
              <input
                value={inlineQuery}
                onChange={(e) => setInlineQuery(e.target.value)}
                placeholder={isZh ? '筛选网站 / 应用 / 路径 / 关键词…' : 'Filter sites, apps, paths…'}
              />
              {inlineQuery && (
                <button
                  type="button"
                  aria-label={t('common.close')}
                  onClick={() => setInlineQuery('')}
                  style={{ display: 'inline-flex', color: 'var(--st-ink-3)' }}
                >
                  <X size={11} />
                </button>
              )}
            </label>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12 }}>
              {STAGES.map((sg) => (
                <span key={sg} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <span className="st-legend-dot" style={{ background: stageColorVar(sg) }} />
                  <strong className="cn-numeric">{formatDuration(stageTotals[sg])}</strong>
                </span>
              ))}
            </div>
          </div>
        </div>

        <div className="st-today-bar__track" style={{ height: 7 }}>
          {STAGES.map((sg) => {
            const pct = (stageTotals[sg] / denom) * 100;
            return pct > 0 ? (
              <span
                key={sg}
                className="st-today-bar__seg"
                style={{ width: `${pct}%`, background: stageColorVar(sg) }}
              />
            ) : null;
          })}
        </div>

        {/* §5.1 选中项目时展开「跨应用项目投入构成条」 */}
        {selectedProject && projectComposition && projectComposition.apps.length > 0 && (
          <div className="st-proj-comp">
            <div className="st-proj-comp__head">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600 }}>
                <FolderKanban size={13} style={{ color: selectedProject.color }} />
                <span>{isZh ? '跨应用项目构成' : 'Cross-App Composition'}</span>
              </span>
              {projectComposition.repos.length > 0 && (
                <span className="st-stage-chip" style={{ background: 'var(--st-hover)', color: 'var(--st-ink-3)' }}>
                  {isZh
                    ? `自动按仓库归组 · ${projectComposition.repos.join(', ')}`
                    : `Auto-grouped by repo · ${projectComposition.repos.join(', ')}`}
                </span>
              )}
            </div>
            <div className="st-today-bar__track" style={{ height: 6 }}>
              {projectComposition.apps.map((a) => (
                <span
                  key={a.name}
                  className="st-today-bar__seg"
                  style={{ width: `${a.pct}%`, background: a.color }}
                  data-tip={`${a.name} · ${formatDuration(a.ms)} (${a.pct}%)`}
                />
              ))}
            </div>
            <div className="st-proj-comp__chips">
              {projectComposition.apps.map((a) => {
                const iconSrc = assetUrl(a.icon);
                return (
                  <button
                    key={a.name}
                    type="button"
                    className="st-proj-comp__chip"
                    onClick={() => a.appId !== null && onSelectApp?.(a.appId)}
                  >
                    <span
                      className="st-vtl__app-ico"
                      style={{ width: 15, height: 15, background: iconSrc ? 'transparent' : a.color }}
                    >
                      {iconSrc ? <img src={iconSrc} alt="" decoding="async" /> : a.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="st-sensitive">{a.name}</span>
                    <strong className="cn-numeric">{a.pct}%</strong>
                    <span className="cn-numeric" style={{ color: 'var(--st-ink-3)' }}>
                      {formatDuration(a.ms)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* 未选项目时提供一键项目快选胶囊 */}
        {!selectedProject && activeProjectPills.length > 0 && (
          <div className="st-proj-comp__chips">
            <span style={{ fontSize: 11.5, color: 'var(--st-ink-3)' }}>
              {isZh ? '活跃项目：' : 'Projects:'}
            </span>
            {activeProjectPills.map((p) => (
              <button
                key={p.id}
                type="button"
                className="st-proj-comp__chip"
                onClick={() => st.setSelectedProjectId(p.id)}
              >
                <span className="st-legend-dot" style={{ background: p.color }} />
                <span>{p.name}</span>
                <strong className="cn-numeric">{formatDuration(p.ms)}</strong>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* 主双栏：左侧 Chronoid 2×2 四维清单（窄屏自动切换单列分段） × 右侧比例垂直时间轴 / 4 分钟流图 */}
      <div className="st-activities-split">
        {/* 左区：Chronoid 2×2 四维拆解清单 */}
        <div className="st-facets-wrap">
          {activeFacet && (
            <div className="st-facet-active-bar">
              <span style={{ fontSize: 12, color: 'var(--st-ink-2)' }}>
                {isZh ? '已联动高亮：' : 'Spotlighting: '}
                <strong className="st-sensitive" style={{ color: 'var(--st-flow)' }}>
                  {activeFacet.label}
                </strong>
                <span className="cn-numeric" style={{ marginLeft: 6, color: 'var(--st-ink-3)' }}>
                  ({activeFacet.sessionIds.size})
                </span>
              </span>
              <button
                type="button"
                className="st-pill-btn"
                style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                onClick={() => setActiveFacet(null)}
              >
                <X size={11} />
                <span>{isZh ? '清除联动' : 'Clear'}</span>
              </button>
            </div>
          )}

          {/* 窄屏（< 1040px）分段切换栏 */}
          <div className="st-facets-narrow-tabs">
            <ScreenTimeSegmented
              options={narrowFacetOptions}
              value={narrowFacet}
              onChange={setNarrowFacet}
            />
          </div>

          <div className="st-facets-grid" data-narrow-tab={narrowFacet}>
            <div className="st-facet-slot" data-facet="sites">
              <FacetCard
                title={isZh ? '网站' : 'Websites'}
                kindIcon={<Globe size={13} style={{ color: 'var(--st-browse)' }} />}
                rows={facets.sites}
                activeKey={activeFacet?.matchKind === 'domain' ? activeFacet.key : null}
                onSelect={toggleFacetSelection}
                onContext={(e, row) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setCtxMenu({ kind: 'facet', x: e.clientX, y: e.clientY, row });
                }}
              />
            </div>
            <div className="st-facet-slot" data-facet="apps">
              <FacetCard
                title={isZh ? '应用' : 'Applications'}
                rows={facets.apps}
                showIcons
                activeKey={activeFacet?.matchKind === 'app' ? activeFacet.key : null}
                onSelect={toggleFacetSelection}
                onOpenApp={onSelectApp}
                onContext={(e, row) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setCtxMenu({ kind: 'facet', x: e.clientX, y: e.clientY, row });
                }}
              />
            </div>
            <div className="st-facet-slot" data-facet="paths">
              <FacetCard
                title={isZh ? '路径与仓库' : 'Paths & Repos'}
                kindIcon={<FolderKanban size={13} style={{ color: 'var(--st-create)' }} />}
                rows={facets.paths}
                activeKey={activeFacet?.matchKind === 'path' ? activeFacet.key : null}
                onSelect={toggleFacetSelection}
                onContext={(e, row) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setCtxMenu({ kind: 'facet', x: e.clientX, y: e.clientY, row });
                }}
              />
            </div>
            <div className="st-facet-slot" data-facet="keywords">
              <FacetCard
                title={isZh ? '高频关键词' : 'Keywords'}
                kindIcon={<Hash size={13} style={{ color: 'var(--st-flow)' }} />}
                rows={facets.keywords}
                activeKey={activeFacet?.matchKind === 'keyword' ? activeFacet.key : null}
                onSelect={toggleFacetSelection}
                onContext={(e, row) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setCtxMenu({ kind: 'facet', x: e.clientX, y: e.clientY, row });
                }}
              />
            </div>
          </div>
        </div>

        {/* 右区：比例垂直时间轴 × 并排日历列 / Drifty 4 分钟流图 */}
        <section className="st-card st-vtl-shell">
          <div className="st-card__head">
            <ScreenTimeSegmented options={modeOptions} value={streamMode} onChange={setStreamMode} />
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button
                type="button"
                className={`st-pill-btn${onlyUnassigned ? ' st-pill-btn--primary' : ''}`}
                onClick={() => setOnlyUnassigned((v) => !v)}
              >
                <span>{isZh ? '未归类' : 'Unassigned'}</span>
                <span className="cn-numeric" style={{ opacity: 0.78 }}>
                  {unassignedCount}
                </span>
              </button>
              <button
                type="button"
                className="st-pill-btn"
                onClick={() => st.setManualOpen(true)}
              >
                <Plus size={13} />
                <span>{t('screenTime.toolbar.addEntry')}</span>
              </button>
            </div>
          </div>

          {streamMode === 'stream4m' ? (
            stream4mHours.length === 0 ? (
              <div className="st-empty" style={{ padding: '24px 12px' }}>
                <span className="st-empty__sub">{t('screenTime.overview.noDataTitle')}</span>
              </div>
            ) : (
              <div
                className="st-stream4m"
                onMouseLeave={() => setHoveredSlot(null)}
              >
                {/* 顶部 4 分钟标尺 + 悬停即时读数 */}
                <div className="st-stream4m__ruler cn-numeric">
                  <span />
                  <div className="st-stream4m__ticks">
                    <span>:00</span>
                    <span>:12</span>
                    <span>:24</span>
                    <span>:36</span>
                    <span>:48</span>
                  </div>
                  <span>{isZh ? '小时主块' : 'Dominant'}</span>
                </div>

                {stream4mHours.map((row) => {
                  const dom = row.dominant;
                  const domIcon = dom ? assetUrl(dom.appIcon) : null;
                  return (
                    <div key={row.hour} className="st-stream4m__row">
                      <span className="cn-numeric st-stream4m__hour">
                        {String(row.hour).padStart(2, '0')}:00
                      </span>
                      <div className="st-stream4m__cells">
                        {row.slots.map((slot, idx) => {
                          const lit =
                            !activeFacet ||
                            (slot.session !== null && activeFacet.sessionIds.has(slot.session.id));
                          return (
                            <button
                              key={idx}
                              type="button"
                              className="st-stream4m__cell"
                              style={{
                                background: slot.stage ? stageColorVar(slot.stage) : 'var(--st-hover)',
                                opacity: !lit ? 0.16 : slot.stage === 'away' ? 0.32 : slot.stage ? 0.92 : 0.42,
                              }}
                              onMouseEnter={() =>
                                setHoveredSlot({
                                  hour: row.hour,
                                  slotIdx: idx,
                                  stage: slot.stage,
                                  appName: slot.session?.appName ?? null,
                                  title: slot.session?.subwindowName || slot.session?.manualNote || null,
                                })
                              }
                              onClick={() => void handleInspectSlotFrame(slot.tsMs, slot.session)}
                              aria-label={`${String(row.hour).padStart(2, '0')}:${String(idx * 4).padStart(2, '0')}`}
                            />
                          );
                        })}
                      </div>

                      {/* §5.3 右侧同步聚合主块活动卡 */}
                      {dom ? (
                        <button
                          type="button"
                          className="st-stream4m__dom"
                          style={{ background: stageSoftVar(dom.stage) }}
                          onClick={() => dom.appId !== null && onSelectApp?.(dom.appId)}
                        >
                          <span
                            className="st-vtl__app-ico"
                            style={{
                              width: 15,
                              height: 15,
                              background: domIcon ? 'transparent' : dom.appColor || fallbackColorForName(dom.appName),
                            }}
                          >
                            {domIcon ? <img src={domIcon} alt="" decoding="async" /> : dom.appName.slice(0, 1).toUpperCase()}
                          </span>
                          <span className="cn-truncate st-sensitive">{dom.appName}</span>
                          <strong className="cn-numeric" style={{ marginLeft: 'auto', color: stageColorVar(dom.stage) }}>
                            {formatDuration(dom.durationMs)}
                          </strong>
                        </button>
                      ) : (
                        <span style={{ fontSize: 11, color: 'var(--st-ink-3)' }}>—</span>
                      )}
                    </div>
                  );
                })}

                <div className="st-rhythm-readout cn-numeric" style={{ minHeight: 20 }}>
                  {hoveredSlot ? (
                    <>
                      <strong>
                        {String(hoveredSlot.hour).padStart(2, '0')}:{String(hoveredSlot.slotIdx * 4).padStart(2, '0')}–
                        {String(hoveredSlot.hour).padStart(2, '0')}:{String(hoveredSlot.slotIdx * 4 + 4).padStart(2, '0')}
                      </strong>
                      {hoveredSlot.appName ? (
                        <>
                          <span className="st-sensitive" style={{ color: 'var(--st-ink)' }}>
                            {hoveredSlot.appName}
                          </span>
                          {hoveredSlot.title && (
                            <span className="st-sensitive cn-truncate" style={{ color: 'var(--st-ink-3)', maxWidth: 200 }}>
                              · {hoveredSlot.title}
                            </span>
                          )}
                        </>
                      ) : (
                        <span style={{ color: 'var(--st-ink-3)' }}>{isZh ? '空白时段' : 'Empty slot'}</span>
                      )}
                    </>
                  ) : (
                    <span style={{ color: 'var(--st-ink-3)' }}>
                      {isZh ? '每格 4 分钟' : '4 min per slot'}
                    </span>
                  )}
                </div>
              </div>
            )
          ) : (
            <ProportionalVerticalTimeline
              dayKey={st.dayKey}
              dayStartMs={data?.dayStartMs ?? 0}
              sessions={sessions}
              calendarEvents={data?.calendarEvents ?? []}
              projects={projects}
              highlightSessionIds={activeFacet?.sessionIds ?? null}
              selectedSessionId={selectedSession?.id ?? null}
              onSelectSession={setSelectedSession}
              onContextSession={(e, s) => {
                e.preventDefault();
                e.stopPropagation();
                setCtxMenu({ kind: 'session', x: e.clientX, y: e.clientY, session: s });
              }}
              onReclassify={(id, stage) => {
                void screenRecord.reclassifySession(id, stage).catch(notify.error);
              }}
              onAssignProject={(id, projectId) => {
                void screenRecord.reclassifySession(id, null, projectId).catch(notify.error);
              }}
              onSelectApp={onSelectApp}
              onOpenManual={() => st.setManualOpen(true)}
              onOpenManualRange={(startMs, endMs) => st.openManualWithRange(startMs, endMs)}
            />
          )}
        </section>
      </div>

      {/* Portal 右键「归类到分期 / 归类到项目并自动建规则」统一菜单（动态翻转原点 + 可打断过渡） */}
      {ctxMenuPresence.mounted &&
        shownCtxMenu &&
        typeof document !== 'undefined' &&
        (() => {
          const flipX = shownCtxMenu.x + 224 > window.innerWidth;
          const flipY = shownCtxMenu.y + 300 > window.innerHeight;
          const menuLeft = flipX ? Math.max(8, shownCtxMenu.x - 224) : shownCtxMenu.x;
          const menuTop = flipY ? Math.max(8, shownCtxMenu.y - 300) : shownCtxMenu.y;
          return createPortal(
            <div
              className="st-ctx-menu cn-glass-thick"
              data-state={ctxMenuPresence.state}
              style={{
                left: menuLeft,
                top: menuTop,
                transformOrigin: `${flipY ? 'bottom' : 'top'} ${flipX ? 'right' : 'left'}`,
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="st-ctx-menu__title">
                {isZh ? '设为分期并建规则' : 'Classify stage & save rule'}
              </div>
              {STAGES.map((sg) => (
                <button
                  key={sg}
                  type="button"
                  className="st-nav-item"
                  style={{ height: 28, fontSize: 12 }}
                  onClick={() => void applyContextStage(shownCtxMenu, sg)}
                >
                  <span className="st-legend-dot" style={{ background: stageColorVar(sg) }} />
                  <span>{t(`screenTime.stages.${sg}`)}</span>
                </button>
              ))}

              <div className="st-ctx-menu__sep" />
              <div className="st-ctx-menu__title">
                {isZh ? '归类到项目并建规则' : 'Assign to project & save rule'}
              </div>
              {projects.slice(0, 6).map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className="st-nav-item"
                  style={{ height: 28, fontSize: 12 }}
                  onClick={() => void applyContextProject(shownCtxMenu, p.id, p.name)}
                >
                  <span className="st-legend-dot" style={{ background: p.color }} />
                  <span className="cn-truncate">{p.name}</span>
                </button>
              ))}
              <button
                type="button"
                className="st-nav-item"
                style={{ height: 28, fontSize: 12, color: 'var(--st-flow)' }}
                onClick={() => {
                  setCtxMenu(null);
                  st.setProjectModalOpen(true);
                }}
              >
                <FolderPlus size={13} />
                <span>{t('screenTime.sidebar.newProject')}</span>
              </button>
            </div>,
            document.body,
          );
        })()}
    </div>
  );
}

function FacetCard({
  title,
  kindIcon,
  rows,
  showIcons = false,
  activeKey,
  onSelect,
  onOpenApp,
  onContext,
}: {
  title: string;
  kindIcon?: React.ReactNode;
  rows: FacetRow[];
  showIcons?: boolean;
  activeKey: string | null;
  onSelect: (row: FacetRow) => void;
  onOpenApp?: (appId: number) => void;
  onContext: (e: React.MouseEvent, row: FacetRow) => void;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const maxMs = Math.max(1, ...rows.map((r) => r.durationMs));

  return (
    <article className="st-card" style={{ padding: 14, gap: 8 }}>
      <div className="st-card__head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {kindIcon}
          <h3 className="st-card__title" style={{ fontSize: 13 }}>
            {title}
          </h3>
        </div>
        <span className="st-card__meta cn-numeric">{rows.length}</span>
      </div>

      {rows.length === 0 ? (
        <span style={{ fontSize: 12, color: 'var(--st-ink-3)' }}>—</span>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          {rows.map((r) => {
            const pct = Math.max(6, Math.round((r.durationMs / maxMs) * 100));
            const iconSrc = showIcons ? assetUrl(r.iconRelPath) : null;
            const isActive = activeKey === r.key;
            const isExpanded = expandedKey === r.key;
            const hasSubs = r.subEntries.length > 0;
            return (
              <div key={r.key} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <div
                  className={`st-facet-row${isActive ? ' is-active' : ''}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelect(r)}
                  onDoubleClick={() => {
                    if (showIcons && r.appId && onOpenApp) onOpenApp(r.appId);
                  }}
                  onContextMenu={(e) => onContext(e, r)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelect(r);
                    }
                  }}
                >
                  <span
                    className="st-facet-row__fill"
                    style={{ width: `${pct}%`, background: stageColorVar(r.stage) }}
                    aria-hidden="true"
                  />

                  <button
                    type="button"
                    className="st-facet-row__chevron"
                    style={{ visibility: hasSubs ? 'visible' : 'hidden' }}
                    aria-label={isExpanded ? 'Collapse' : 'Expand'}
                    onClick={(e) => {
                      e.stopPropagation();
                      setExpandedKey(isExpanded ? null : r.key);
                    }}
                  >
                    {isExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  </button>

                  {showIcons ? (
                    <span
                      className="st-vtl__app-ico"
                      style={{
                        background: iconSrc ? 'transparent' : r.accentColor || fallbackColorForName(r.label),
                        position: 'relative',
                      }}
                    >
                      {iconSrc ? <img src={iconSrc} alt="" decoding="async" /> : r.label.slice(0, 1).toUpperCase()}
                    </span>
                  ) : (
                    <span
                      className="st-legend-dot"
                      style={{ background: stageColorVar(r.stage), position: 'relative' }}
                    />
                  )}

                  <span className="cn-truncate st-sensitive" style={{ flex: 1, position: 'relative' }}>
                    {r.label}
                  </span>

                  <span
                    className="cn-numeric"
                    style={{ color: 'var(--st-ink-2)', fontSize: 11.5, position: 'relative', whiteSpace: 'nowrap' }}
                  >
                    {formatDuration(r.durationMs)}
                  </span>

                  <button
                    type="button"
                    className="st-icon-btn st-facet-row__menu"
                    style={{ width: 20, height: 20, position: 'relative' }}
                    data-tip={isZh ? '归类到项目或建规则' : 'Classify / assign project'}
                    onClick={(e) => {
                      e.stopPropagation();
                      onContext(e, r);
                    }}
                  >
                    <MoreHorizontal size={12} />
                  </button>
                </div>

                {isExpanded && hasSubs && (
                  <div className="st-facet-subs">
                    {r.subEntries.map((sub) => (
                      <div key={sub.label} className="st-facet-sub">
                        <span className="cn-truncate st-sensitive">{sub.label}</span>
                        <span className="cn-numeric">{formatDuration(sub.durationMs)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </article>
  );
}
