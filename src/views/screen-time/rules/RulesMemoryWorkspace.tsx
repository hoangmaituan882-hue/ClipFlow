// 「规则与记忆」工作台（严格对齐设计稿 §7.2）：
// - 分页 1「规则引擎」：左规则表（支持网址/标题/应用/路径/关键词 + 目标分期与项目 + 本周命中统计）× 右「未归类待处理池」（一键设为心流/创作/分心或归入项目，清零即闭环）
// - 分页 2「三列分类浏览 (Miller)」：4 分期（含时长与数量）→ 该分期应用（真实图标）→ 子窗口明细与一键改分期规则
// - 分页 3「Memory.md」：本地透明可编辑 Markdown 偏好档案

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BookOpen,
  CheckCircle2,
  Columns3,
  Inbox,
  Plus,
  RefreshCw,
  Save,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { assetUrl } from '@/lib/platform';
import type { ScreenStage } from '@/lib/types';
import { Select, Switch } from '@/ui/controls';
import { notify } from '@/ui/overlays';

import { fallbackColorForName, formatDuration, stageColorVar, stageSoftVar } from '../format';
import { ScreenTimeSegmented } from '../ScreenTimeSegmented';
import { useScreenTime } from '../useScreenTimeState';

type SubTab = 'rules' | 'miller' | 'memory';
type MatchKind = 'domain' | 'title' | 'app' | 'path' | 'keyword';
const STAGES: ScreenStage[] = ['flow', 'create', 'browse', 'distract'];

export function RulesMemoryWorkspace() {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();

  const [subTab, setSubTab] = useState<SubTab>('rules');
  const [matchKind, setMatchKind] = useState<MatchKind>('domain');
  const [pattern, setPattern] = useState('');
  const [targetStage, setTargetStage] = useState<ScreenStage>('create');
  const [targetProjectId, setTargetProjectId] = useState<string>('');
  const [dismissedPoolKeys, setDismissedPoolKeys] = useState<Set<string>>(() => new Set());

  // Miller 三列状态
  const [millerStage, setMillerStage] = useState<ScreenStage>('flow');
  const [millerAppId, setMillerAppId] = useState<number | null>(null);

  // Memory.md 编辑器状态
  const [memoryDraft, setMemoryDraft] = useState('');
  const [savingMem, setSavingMem] = useState(false);
  const [recalcBusy, setRecalcBusy] = useState(false);

  const { data: rules = [] } = useQuery({
    queryKey: ['sr-rules'],
    queryFn: () => screenRecord.listRules(),
  });

  const { data: apps = [] } = useQuery({
    queryKey: ['sr-apps', st.dayKey],
    queryFn: () => screenRecord.appsSummary(st.dayKey),
  });

  const { data: dayData } = useQuery({
    queryKey: ['sr-day', st.dayKey],
    queryFn: () => screenRecord.dayOverview(st.dayKey),
  });

  const { data: memoryText } = useQuery({
    queryKey: ['sr-memory-md'],
    queryFn: () => screenRecord.readMemoryMd(),
  });

  useEffect(() => {
    if (memoryText !== undefined) {
      setMemoryDraft(memoryText);
    }
  }, [memoryText]);

  const projects = useMemo(() => st.sidebarSummary?.projects ?? [], [st.sidebarSummary?.projects]);
  const projectMap = useMemo(() => {
    const m = new Map<string, { name: string; color: string }>();
    for (const p of projects) m.set(p.id, { name: p.name, color: p.color });
    return m;
  }, [projects]);

  // §7.2 右侧「未归类待处理池」：聚合当日未命中规则且未归项目的活跃条目
  const unassignedPool = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        label: string;
        sub: string;
        matchKind: MatchKind;
        pattern: string;
        durationMs: number;
        iconRelPath: string | null;
        color: string | null;
      }
    >();
    for (const s of dayData?.sessions ?? []) {
      if (s.stage === 'away' || s.ruleId !== null || s.projectId !== null) continue;
      const kind: MatchKind = s.domain ? 'domain' : s.gitRepo || s.filePath ? 'path' : 'app';
      const pat = (s.domain || s.gitRepo || s.filePath || s.exeKey || s.appName).slice(0, 64);
      const key = `${kind}:${pat.toLowerCase()}`;
      if (dismissedPoolKeys.has(key)) continue;
      const cur = map.get(key) ?? {
        key,
        label: s.domain || s.gitRepo || s.appName,
        sub: s.domain ? s.appName : s.subwindowName || s.exeKey,
        matchKind: kind,
        pattern: pat,
        durationMs: 0,
        iconRelPath: s.appIcon,
        color: s.appColor,
      };
      cur.durationMs += s.durationMs;
      map.set(key, cur);
    }
    return Array.from(map.values())
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, 12);
  }, [dayData?.sessions, dismissedPoolKeys]);

  const tabOptions = useMemo<{ value: SubTab; label: string }[]>(
    () => [
      { value: 'rules', label: isZh ? `规则引擎 (${rules.length})` : `Rules (${rules.length})` },
      { value: 'miller', label: isZh ? '三列分类浏览' : 'Miller Browser' },
      { value: 'memory', label: 'Memory.md' },
    ],
    [isZh, rules.length],
  );

  const stageDurations = useMemo(() => {
    const sums: Record<ScreenStage, number> = { flow: 0, create: 0, browse: 0, distract: 0, away: 0 };
    for (const a of apps) {
      sums[a.app.defaultStage] = (sums[a.app.defaultStage] ?? 0) + a.monthMs;
    }
    return sums;
  }, [apps]);

  const millerApps = useMemo(
    () => apps.filter((a) => a.app.defaultStage === millerStage).sort((a, b) => b.monthMs - a.monthMs),
    [apps, millerStage],
  );

  const millerSubwindows = useMemo(() => {
    if (!millerAppId || !dayData) return [];
    const map = new Map<string, { title: string; domain: string | null; ms: number; stage: ScreenStage }>();
    for (const s of dayData.sessions) {
      if (s.appId !== millerAppId) continue;
      const key = s.subwindowName || s.domain || s.appName;
      const cur = map.get(key) ?? { title: key, domain: s.domain, ms: 0, stage: s.stage };
      cur.ms += s.durationMs;
      map.set(key, cur);
    }
    return Array.from(map.values()).sort((a, b) => b.ms - a.ms);
  }, [dayData, millerAppId]);

  const invalidateRules = () => {
    void qc.invalidateQueries({ queryKey: ['sr-rules'] });
    void qc.invalidateQueries({ queryKey: ['sr-day'] });
    void qc.invalidateQueries({ queryKey: ['sr-week'] });
    void qc.invalidateQueries({ queryKey: ['sr-month'] });
    void qc.invalidateQueries({ queryKey: ['sr-apps'] });
  };

  const handleRecalcRecent = async () => {
    if (recalcBusy) return;
    setRecalcBusy(true);
    try {
      const updated = await screenRecord.reclassifyRecent(7);
      invalidateRules();
      notify.success(
        isZh
          ? updated > 0
            ? `已按最新规则重算近 7 天，更新 ${updated} 段活动`
            : '近 7 天活动均已与当前规则保持一致'
          : updated > 0
            ? `Recalculated last 7 days · ${updated} sessions updated`
            : 'Last 7 days already match current rules',
      );
    } catch (err) {
      notify.error(err);
    } finally {
      setRecalcBusy(false);
    }
  };

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pattern.trim()) return;
    try {
      await screenRecord.createRule({
        matchKind,
        pattern: pattern.trim(),
        targetStage,
        targetProjectId: targetProjectId || null,
        priority: 40,
        origin: 'user',
      });
      setPattern('');
      invalidateRules();
      notify.success(isZh ? '规则已生效并自动重算近 7 天记录' : 'Rule saved & recalculated last 7 days');
    } catch (err) {
      notify.error(err);
    }
  };

  const handleQuickPoolRule = async (
    item: (typeof unassignedPool)[number],
    stage: ScreenStage | null,
    projectId?: string | null,
  ) => {
    try {
      await screenRecord.createRule({
        matchKind: item.matchKind,
        pattern: item.pattern,
        targetStage: stage,
        targetProjectId: projectId ?? null,
        priority: 30,
        origin: 'unassigned_pool',
      });
      setDismissedPoolKeys((prev) => new Set(prev).add(item.key));
      invalidateRules();
      notify.success(
        isZh ? `已归类并重算近 7 天：${item.label}` : `Rule saved & recalculated: ${item.label}`,
      );
    } catch (err) {
      notify.error(err);
    }
  };

  const handleSaveMemory = async () => {
    setSavingMem(true);
    try {
      await screenRecord.writeMemoryMd(memoryDraft);
      notify.success(isZh ? 'Memory.md 已原子保存' : 'Memory.md saved');
    } catch (err) {
      notify.error(err);
    } finally {
      setSavingMem(false);
    }
  };

  const matchKindLabel = (k: string) => {
    if (!isZh) return k;
    switch (k) {
      case 'domain':
        return '网址';
      case 'title':
        return '标题';
      case 'app':
        return '应用';
      case 'path':
        return '路径';
      case 'keyword':
        return '关键词';
      default:
        return k;
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <ScreenTimeSegmented options={tabOptions} value={subTab} onChange={setSubTab} />
        {subTab === 'rules' && unassignedPool.length > 0 && (
          <span className="st-stage-chip cn-numeric" style={{ background: 'var(--st-distract-soft)', color: 'var(--st-distract)' }}>
            <Inbox size={11} />
            <span>{isZh ? `待归类 ${unassignedPool.length} 项` : `${unassignedPool.length} unassigned`}</span>
          </span>
        )}
      </div>

      {subTab === 'rules' && (
        <div className="st-rules-split">
          {/* 左区：规则引擎表 */}
          <section className="st-card">
            <div className="st-card__head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <SlidersHorizontal size={15} style={{ color: 'var(--st-flow)' }} />
                <h3 className="st-card__title">{t('screenTime.phaseHint.rulesTitle')}</h3>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button
                  type="button"
                  className="st-pill-btn"
                  style={{ height: 24, padding: '0 9px', fontSize: 11.5 }}
                  disabled={recalcBusy}
                  onClick={() => void handleRecalcRecent()}
                  data-tip={isZh ? '按当前启用规则回溯重算近 7 天自动记录' : 'Re-apply enabled rules across last 7 days'}
                >
                  <RefreshCw size={11} className={recalcBusy ? 'cn-spin' : undefined} />
                  <span>{isZh ? '重算近 7 天' : 'Recalc 7d'}</span>
                </button>
                <span className="st-card__meta cn-numeric">{rules.length}</span>
              </div>
            </div>

            <form
              onSubmit={(e) => void handleAddRule(e)}
              style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}
            >
              <Select
                size="lg"
                style={{ width: 'auto', minWidth: 104 }}
                ariaLabel={isZh ? '匹配条件' : 'Match field'}
                value={matchKind}
                onChange={(v) => setMatchKind(v as MatchKind)}
                options={[
                  { value: 'domain', label: t('screenTime.phaseHint.ruleKindDomain') },
                  { value: 'title', label: t('screenTime.phaseHint.ruleKindTitle') },
                  { value: 'app', label: t('screenTime.phaseHint.ruleKindApp') },
                  { value: 'path', label: isZh ? '路径/仓库' : 'Path / Repo' },
                  { value: 'keyword', label: t('screenTime.phaseHint.ruleKindKeyword') },
                ]}
              />
              <input
                className="st-input"
                style={{ flex: '1 1 180px' }}
                value={pattern}
                onChange={(e) => setPattern(e.target.value)}
                placeholder={t('screenTime.phaseHint.rulePattern')}
              />
              <Select
                size="lg"
                style={{ width: 'auto', minWidth: 92 }}
                ariaLabel={isZh ? '目标分期' : 'Target stage'}
                value={targetStage}
                onChange={(v) => setTargetStage(v as ScreenStage)}
                options={STAGES.map((sg) => ({ value: sg, label: t(`screenTime.stages.${sg}`) }))}
              />
              {projects.length > 0 && (
                <Select
                  size="lg"
                  style={{ width: 'auto', minWidth: 112 }}
                  ariaLabel={isZh ? '目标项目' : 'Target project'}
                  value={targetProjectId}
                  onChange={setTargetProjectId}
                  options={[
                    { value: '', label: isZh ? '不指定项目' : 'Any project' },
                    ...projects.map((p) => ({ value: p.id, label: p.name })),
                  ]}
                />
              )}
              <button type="submit" className="st-pill-btn st-pill-btn--primary">
                <Plus size={14} />
                <span>{t('screenTime.phaseHint.addRule')}</span>
              </button>
            </form>

            {rules.length === 0 ? (
              <div className="st-empty">
                <p className="st-empty__sub">{t('screenTime.phaseHint.rulesSub')}</p>
              </div>
            ) : (
              <table className="st-table">
                <tbody>
                  {rules.map((r) => {
                    const proj = r.targetProjectId ? projectMap.get(r.targetProjectId) : null;
                    return (
                      <tr key={r.id}>
                        <td>
                          <Switch
                            size="sm"
                            checked={r.enabled}
                            label={r.pattern}
                            onChange={(v) =>
                              void screenRecord
                                .toggleRule(r.id, v)
                                .then(invalidateRules)
                                .catch(notify.error)
                            }
                          />
                        </td>
                        <td>
                          <span className="st-stage-chip" style={{ background: 'var(--st-hover)', color: 'var(--st-ink-2)' }}>
                            {matchKindLabel(r.matchKind)}
                          </span>
                        </td>
                        <td className="st-sensitive" style={{ fontWeight: 600 }}>
                          {r.pattern}
                        </td>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                            {r.targetStage && (
                              <span
                                className="st-stage-chip"
                                style={{
                                  background: stageSoftVar(r.targetStage),
                                  color: stageColorVar(r.targetStage),
                                }}
                              >
                                {t(`screenTime.stages.${r.targetStage}`)}
                              </span>
                            )}
                            {proj && (
                              <span className="st-stage-chip" style={{ background: 'var(--st-hover)', color: 'var(--st-ink-2)' }}>
                                <span className="st-legend-dot" style={{ background: proj.color }} />
                                <span>{proj.name}</span>
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="cn-numeric" style={{ color: 'var(--st-ink-3)', whiteSpace: 'nowrap', fontSize: 11.5 }}>
                          {isZh
                            ? `本周 ${r.hitsWeek} · 累计 ${r.hitsTotal}`
                            : `${r.hitsWeek}/wk · ${r.hitsTotal}`}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <button
                            type="button"
                            className="st-icon-btn"
                            aria-label={t('common.delete')}
                            onClick={() =>
                              void screenRecord
                                .deleteRule(r.id)
                                .then(invalidateRules)
                                .catch(notify.error)
                            }
                          >
                            <Trash2 size={14} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>

          {/* 右区：§7.2 未归类待处理池 */}
          <aside className="st-card">
            <div className="st-card__head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                <Inbox size={14} style={{ color: 'var(--st-distract)' }} />
                <h3 className="st-card__title" style={{ fontSize: 13.5 }}>
                  {isZh ? '未归类待处理池' : 'Unassigned Pool'}
                </h3>
              </div>
              <span className="st-card__meta cn-numeric">{unassignedPool.length}</span>
            </div>

            {unassignedPool.length === 0 ? (
              <div className="st-empty" style={{ padding: '28px 12px' }}>
                <CheckCircle2 size={22} style={{ color: 'var(--st-good)' }} />
                <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--st-ink)' }}>
                  {isZh ? '今日条目已全部归类' : 'Inbox zero'}
                </span>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {unassignedPool.map((item) => {
                  const iconSrc = assetUrl(item.iconRelPath);
                  return (
                    <div key={item.key} className="st-pool-item">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                        <span
                          className="st-vtl__app-ico"
                          style={{
                            width: 18,
                            height: 18,
                            background: iconSrc ? 'transparent' : item.color || fallbackColorForName(item.label),
                          }}
                        >
                          {iconSrc ? <img src={iconSrc} alt="" decoding="async" /> : item.label.slice(0, 1).toUpperCase()}
                        </span>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div className="st-sensitive cn-truncate" style={{ fontSize: 12.5, fontWeight: 600 }}>
                            {item.label}
                          </div>
                          <div className="st-sensitive cn-truncate" style={{ fontSize: 11, color: 'var(--st-ink-3)' }}>
                            {item.sub}
                          </div>
                        </div>
                        <span className="cn-numeric" style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--st-ink-2)' }}>
                          {formatDuration(item.durationMs)}
                        </span>
                        <button
                          type="button"
                          className="st-icon-btn"
                          style={{ width: 20, height: 20 }}
                          data-tip={isZh ? '忽略' : 'Dismiss'}
                          onClick={() => setDismissedPoolKeys((prev) => new Set(prev).add(item.key))}
                        >
                          <X size={11} />
                        </button>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                        {(['flow', 'create', 'distract'] as const).map((sg) => (
                          <button
                            key={sg}
                            type="button"
                            className="st-stage-chip"
                            style={{
                              cursor: 'pointer',
                              background: stageSoftVar(sg),
                              color: stageColorVar(sg),
                            }}
                            onClick={() => void handleQuickPoolRule(item, sg)}
                          >
                            {isZh ? `设为${t(`screenTime.stages.${sg}`)}` : t(`screenTime.stages.${sg}`)}
                          </button>
                        ))}
                        {projects.length > 0 && (
                          <Select
                            size="xs"
                            style={{ marginLeft: 'auto' }}
                            ariaLabel={isZh ? '归入项目' : 'Assign project'}
                            value=""
                            onChange={(v) => {
                              if (v) void handleQuickPoolRule(item, null, v);
                            }}
                            options={[
                              { value: '', label: isZh ? '归入项目…' : 'Project…' },
                              ...projects.map((p) => ({ value: p.id, label: p.name })),
                            ]}
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </aside>
        </div>
      )}

      {subTab === 'miller' && (
        <section className="st-card">
          <div className="st-card__head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Columns3 size={15} style={{ color: 'var(--st-accent)' }} />
              <h3 className="st-card__title">
                {isZh ? '分类浏览' : 'Category Browser'}
              </h3>
            </div>
            <span className="st-card__meta cn-numeric">{apps.length}</span>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '190px minmax(210px, 1fr) minmax(250px, 1.35fr)',
              gap: 10,
              minHeight: 360,
            }}
            className="st-day-bento"
          >
            {/* Col 1: 4 分期（含 30 日时长与应用计数） */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, borderRight: '0.5px solid var(--st-line)', paddingRight: 8 }}>
              {STAGES.map((sg) => {
                const cnt = apps.filter((a) => a.app.defaultStage === sg).length;
                return (
                  <button
                    key={sg}
                    type="button"
                    className="st-nav-item"
                    data-active={millerStage === sg}
                    onClick={() => {
                      setMillerStage(sg);
                      setMillerAppId(null);
                    }}
                  >
                    <span className="st-legend-dot" style={{ background: stageColorVar(sg) }} />
                    <span>{t(`screenTime.stages.${sg}`)}</span>
                    <span className="cn-numeric" style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--st-ink-3)' }}>
                      {stageDurations[sg] > 0 ? formatDuration(stageDurations[sg]) : cnt}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Col 2: 该分期下的应用（带真实图标与 30 日时长） */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, borderRight: '0.5px solid var(--st-line)', paddingRight: 8, overflowY: 'auto', maxHeight: 400 }}>
              {millerApps.length === 0 ? (
                <span style={{ fontSize: 12, color: 'var(--st-ink-3)', padding: 8 }}>—</span>
              ) : (
                millerApps.map((item) => {
                  const iconSrc = assetUrl(item.app.iconRelPath);
                  return (
                    <button
                      key={item.app.id}
                      type="button"
                      className="st-nav-item"
                      data-active={millerAppId === item.app.id}
                      onClick={() => setMillerAppId(item.app.id)}
                    >
                      <span
                        className="st-vtl__app-ico"
                        style={{
                          width: 17,
                          height: 17,
                          background: iconSrc
                            ? 'transparent'
                            : item.app.dominantColor || fallbackColorForName(item.app.displayName),
                        }}
                      >
                        {iconSrc ? <img src={iconSrc} alt="" decoding="async" /> : item.app.displayName.slice(0, 1).toUpperCase()}
                      </span>
                      <span className="cn-truncate st-sensitive">{item.app.displayName}</span>
                      <span className="cn-numeric" style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--st-ink-3)' }}>
                        {formatDuration(item.monthMs)}
                      </span>
                    </button>
                  );
                })
              )}
            </div>

            {/* Col 3: 选中应用的子窗口与一键改分期规则 */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, overflowY: 'auto', maxHeight: 400 }}>
              {!millerAppId ? (
                <span style={{ fontSize: 12, color: 'var(--st-ink-3)', padding: 8 }}>
                  {isZh ? '选择中间一列的应用查看子窗口并细化规则' : 'Select an app to inspect subwindows'}
                </span>
              ) : millerSubwindows.length === 0 ? (
                <span style={{ fontSize: 12, color: 'var(--st-ink-3)', padding: 8 }}>
                  {isZh ? '当日暂无子窗口记录' : 'No subwindows recorded today'}
                </span>
              ) : (
                millerSubwindows.map((sw) => (
                  <div key={sw.title} className="st-drift-row" style={{ justifyContent: 'space-between' }}>
                    <span className="cn-truncate st-sensitive" style={{ flex: 1 }}>
                      {sw.title}
                    </span>
                    <span className="cn-numeric" style={{ fontSize: 11, color: 'var(--st-ink-3)', whiteSpace: 'nowrap' }}>
                      {formatDuration(sw.ms)}
                    </span>
                    <Select
                      size="xs"
                      ariaLabel={isZh ? '子窗口分期' : 'Subwindow stage'}
                      value={sw.stage}
                      onChange={(v) => {
                        const target = v as ScreenStage;
                        void screenRecord
                          .createRule({
                            matchKind: sw.domain ? 'domain' : 'title',
                            pattern: sw.domain || sw.title.slice(0, 48),
                            targetStage: target,
                            priority: 25,
                            origin: 'miller',
                          })
                          .then(() => {
                            invalidateRules();
                            notify.success(isZh ? '已生成子窗口规则' : 'Subwindow rule saved');
                          })
                          .catch(notify.error);
                      }}
                      options={STAGES.map((s) => ({ value: s, label: t(`screenTime.stages.${s}`) }))}
                    />
                  </div>
                ))
              )}
            </div>
          </div>
        </section>
      )}

      {subTab === 'memory' && (
        <section className="st-card">
          <div className="st-card__head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <BookOpen size={15} style={{ color: 'var(--st-flow)' }} />
              <h3 className="st-card__title">Memory.md</h3>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="cn-numeric" style={{ fontSize: 11.5, color: 'var(--st-ink-3)' }}>
                {(new TextEncoder().encode(memoryDraft).length / 1024).toFixed(1)} / 32 KB
              </span>
              <button
                type="button"
                className="st-pill-btn st-pill-btn--primary"
                disabled={savingMem}
                onClick={() => void handleSaveMemory()}
              >
                <Save size={13} />
                <span>{isZh ? '保存记忆' : 'Save'}</span>
              </button>
            </div>
          </div>
          <textarea
            value={memoryDraft}
            onChange={(e) => setMemoryDraft(e.target.value)}
            rows={14}
            style={{
              width: '100%',
              padding: 14,
              borderRadius: 12,
              border: '0.5px solid var(--st-line-strong)',
              background: 'var(--st-card-subtle)',
              color: 'var(--st-ink)',
              fontFamily: 'var(--cn-font-mono, ui-monospace, monospace)',
              fontSize: 12.5,
              lineHeight: 1.6,
              resize: 'vertical',
            }}
          />
        </section>
      )}
    </div>
  );
}
