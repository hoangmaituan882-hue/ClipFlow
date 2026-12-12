// 右侧概览检查器（Apple HIG 实底检查器面板 + 复用 ClipFlow Segmented / Button）：
// 选中时间段时即刻切换为所选时段明细，未选时汇总当前可见范围。

import { ChevronDown, Music2, Tag, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { assetUrl } from '@/lib/platform';
import type { PulseCategoriesFile } from '@/lib/types';
import { AnimatedValue, Button, Collapsible, Segmented, Select } from '@/ui/controls';

import {
  type AnalyzedApp,
  type CategoryTreeNode,
  fmtGiBFromMiB,
  fmtPct,
  fmtPulseDuration,
  fmtRangeHeader,
  fmtRateMiB,
  type MetricRangeStats,
  type PulseRangeAnalysis,
  UNCATEGORIZED_ID,
} from './pulseModel';

interface PulseInspectorPanelProps {
  analysis: PulseRangeAnalysis;
  isSelection: boolean;
  memTotalMb: number | null;
  vramTotalMb: number | null;
  gpuName: string | null;
  categories: PulseCategoriesFile | null;
  onClearSelection: () => void;
  onAssignAppCategory: (exeKey: string, categoryId: string) => void;
  onOpenCategoriesModal: () => void;
  onClose: () => void;
}

type InspectorTab = 'activity' | 'performance' | 'media';
type ActivityMode = 'apps' | 'categories';

export function PulseInspectorPanel({
  analysis,
  isSelection,
  memTotalMb,
  vramTotalMb,
  gpuName,
  categories,
  onClearSelection,
  onAssignAppCategory,
  onOpenCategoriesModal,
  onClose,
}: PulseInspectorPanelProps) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');

  const [tab, setTab] = useState<InspectorTab>('activity');
  const [actMode, setActMode] = useState<ActivityMode>('categories');
  const [collapsedCats, setCollapsedCats] = useState<Set<string>>(() => new Set());
  const [expandedAppId, setExpandedAppId] = useState<number | null>(null);

  const toggleCat = (id: string) => {
    setCollapsedCats((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const catOptions = categories?.categories ?? [];
  const activeDenom = Math.max(1, analysis.activeMs);

  const renderAppRow = (app: AnalyzedApp, indent = 0) => {
    const iconSrc = assetUrl(app.iconRelPath);
    const isExpanded = expandedAppId === app.appId;
    return (
      <div key={app.appId} className="pl-insp-app-wrap">
        <div
          className="pl-insp-app"
          role="button"
          tabIndex={0}
          aria-expanded={isExpanded}
          style={{ paddingLeft: 8 + indent * 14 }}
          onClick={() => setExpandedAppId(isExpanded ? null : app.appId)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setExpandedAppId(isExpanded ? null : app.appId);
            }
          }}
        >
          <span className="pl-insp-app__ico">
            {iconSrc ? (
              <img src={iconSrc} alt="" decoding="async" />
            ) : (
              <span className="pl-insp-app__fallback" style={{ background: app.categoryColor }}>
                {app.displayName.slice(0, 1).toUpperCase()}
              </span>
            )}
          </span>
          <span className="pl-insp-app__name st-sensitive cn-truncate">{app.displayName}</span>
          <span className="pl-insp-app__dur cn-numeric">{fmtPulseDuration(app.activeMs, isZh)}</span>
          <span className="pl-insp-app__pct cn-numeric">{Math.round(app.sharePct)}%</span>
        </div>

        <Collapsible open={isExpanded}>
          <div className="pl-insp-app-detail" style={{ marginLeft: 10 + indent * 12 }}>
            <div className="pl-insp-app-detail__row">
              <span className="pl-insp-app-detail__lbl">
                <Tag size={11} strokeWidth={1.5} />
                <span>{isZh ? '分类' : 'Category'}</span>
              </span>
              <Select
                size="xs"
                ariaLabel={isZh ? `${app.displayName} 分类` : `${app.displayName} category`}
                value={app.categoryId === UNCATEGORIZED_ID ? '' : app.categoryId}
                onChange={(v) => {
                  if (v) onAssignAppCategory(app.exeKey, v);
                }}
                options={[
                  { value: '', label: isZh ? '未分类' : 'Uncategorized' },
                  ...catOptions.map((c) => ({
                    value: c.id,
                    label: c.parent_id ? `↳ ${c.name}` : c.name,
                  })),
                ]}
              />
            </div>
            {app.contexts.length > 0 && (
              <div className="pl-insp-ctx-list">
                {app.contexts.slice(0, 5).map((ctx, i) => (
                  <div key={i} className="pl-insp-ctx">
                    <span className="cn-truncate st-sensitive">{ctx.domain || ctx.title}</span>
                    <span className="cn-numeric">{fmtPulseDuration(ctx.durationMs, isZh)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </Collapsible>
      </div>
    );
  };

  const renderCategoryNode = (node: CategoryTreeNode, depth = 0) => {
    const isCollapsed = collapsedCats.has(node.id);
    return (
      <div key={node.id} className="pl-cat-node">
        <button
          type="button"
          className="pl-cat-head"
          style={{ paddingLeft: 4 + depth * 12 }}
          aria-expanded={!isCollapsed}
          onClick={() => toggleCat(node.id)}
        >
          <span className="cn-chevron" data-open={!isCollapsed}>
            <ChevronDown size={12} strokeWidth={1.5} />
          </span>
          <span className="pl-cat-dot" style={{ background: node.color }} />
          <span className="pl-cat-name cn-truncate">{node.name}</span>
          <span className="pl-cat-cnt cn-numeric">{node.appCount}</span>
          <span className="pl-cat-dur cn-numeric">{fmtPulseDuration(node.activeMs, isZh)}</span>
          <span className="pl-cat-pct cn-numeric">{Math.round(node.sharePct)}%</span>
        </button>

        <Collapsible open={!isCollapsed}>
          <div className="pl-cat-body">
            {node.children.map((ch) => renderCategoryNode(ch, depth + 1))}
            {node.apps.map((app) => renderAppRow(app, depth + 1))}
          </div>
        </Collapsible>
      </div>
    );
  };

  return (
    <aside className="pl-inspector" aria-label={isZh ? '时段详情' : 'Range details'}>
      <div className="pl-insp-head">
        <div className="pl-insp-head__title">
          <span>{isSelection ? (isZh ? '所选时段' : 'Selection') : isZh ? '当前范围' : 'Visible Range'}</span>
          {isSelection && (
            <button type="button" className="pl-chip-clear" onClick={onClearSelection}>
              {isZh ? '取消选择' : 'Clear'}
            </button>
          )}
        </div>
        <button
          type="button"
          className="pl-icon-btn pl-icon-btn--sm"
          aria-label={isZh ? '收起边栏' : 'Hide sidebar'}
          onClick={onClose}
        >
          <X size={14} strokeWidth={1.5} />
        </button>
      </div>

      <div className="pl-insp-hero">
        <div className="pl-insp-hero__row">
          <strong className="pl-insp-hero__dur cn-numeric">
            <AnimatedValue value={fmtPulseDuration(analysis.spanMs, isZh)} variant="pop" />
          </strong>
          <span className="pl-insp-hero__badge">
            {isSelection ? (isZh ? '已选时长' : 'Selected') : isZh ? '可见时长' : 'Visible'}
          </span>
        </div>
        <div className="pl-insp-hero__range cn-numeric">
          {fmtRangeHeader(analysis.startMs, analysis.endMs, isZh)}
        </div>
      </div>

      <div className="pl-insp-tabs-wrap">
        <Segmented
          className="pl-seg-full"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'activity', label: isZh ? '活动' : 'Activity' },
            { value: 'performance', label: isZh ? '性能' : 'Performance' },
            { value: 'media', label: isZh ? '媒体' : 'Media' },
          ]}
        />
      </div>

      <div className="pl-insp-body">
        {tab === 'activity' && (
          <>
            <div className="pl-insp-split">
              <div>
                <div className="pl-insp-split__lbl">
                  <i style={{ background: '#32ade6' }} />
                  <span>{isZh ? '使用' : 'Active'}</span>
                </div>
                <strong className="pl-insp-split__val cn-numeric">
                  <AnimatedValue value={fmtPulseDuration(analysis.activeMs, isZh)} />
                </strong>
              </div>
              <div style={{ textAlign: 'right' }}>
                <div className="pl-insp-split__lbl" style={{ justifyContent: 'flex-end' }}>
                  <i style={{ background: 'var(--cn-orange)' }} />
                  <span>{isZh ? '离开' : 'Idle'}</span>
                </div>
                <strong className="pl-insp-split__val cn-numeric">
                  <AnimatedValue value={fmtPulseDuration(analysis.afkMs, isZh)} align="end" />
                </strong>
              </div>
            </div>

            {analysis.categoryTree.length > 0 && (
              <div className="pl-insp-bar" aria-hidden="true">
                {analysis.categoryTree.map((c) => {
                  const pct = (c.activeMs / activeDenom) * 100;
                  if (pct < 0.8) return null;
                  return (
                    <span
                      key={c.id}
                      style={{ width: `${pct}%`, background: c.color }}
                      title={`${c.name} ${Math.round(pct)}%`}
                    />
                  );
                })}
              </div>
            )}

            <Segmented
              className="pl-seg-full"
              value={actMode}
              onChange={setActMode}
              options={[
                { value: 'apps', label: isZh ? '应用' : 'Apps' },
                { value: 'categories', label: isZh ? '分类' : 'Categories' },
              ]}
            />

            {analysis.apps.length === 0 ? (
              <div className="pl-insp-empty">
                {isZh ? '这段时间没有活动记录' : 'No activity in this range'}
              </div>
            ) : actMode === 'apps' ? (
              <div className="pl-insp-list">{analysis.apps.map((a) => renderAppRow(a, 0))}</div>
            ) : (
              <div className="pl-insp-list">
                {analysis.categoryTree.map((root) => renderCategoryNode(root, 0))}
              </div>
            )}

            <div className="pl-insp-foot">
              <div className="pl-insp-kv">
                <span>{isZh ? '切换应用' : 'Switches'}</span>
                <strong className="cn-numeric">{analysis.appSwitches}</strong>
              </div>
              <div className="pl-insp-kv">
                <span>{isZh ? '前台合计' : 'Foreground'}</span>
                <strong className="cn-numeric">{fmtPulseDuration(analysis.foregroundMs, isZh)}</strong>
              </div>
              <Button
                variant="secondary"
                size="sm"
                icon={Tag}
                style={{ width: '100%', marginTop: 4 }}
                onClick={onOpenCategoriesModal}
              >
                {isZh ? '管理分类' : 'Manage Categories'}
              </Button>
            </div>
          </>
        )}

        {tab === 'performance' && (
          <div className="pl-perf-cards">
            <PerfMetricCard
              title="CPU"
              color="#32ade6"
              stat={analysis.metrics.cpu}
              fmtAvg={(v) => fmtPct(v)}
              fmtPeak={(v) => fmtPct(v, 0)}
              spanMs={analysis.spanMs}
              isZh={isZh}
            />
            <PerfMetricCard
              title={isZh ? '内存' : 'Memory'}
              subtitle={memTotalMb ? `${isZh ? '共' : 'Total'} ${fmtGiBFromMiB(memTotalMb)}` : undefined}
              color="#0a84ff"
              stat={analysis.metrics.mem}
              fmtAvg={fmtGiBFromMiB}
              fmtPeak={fmtGiBFromMiB}
              spanMs={analysis.spanMs}
              isZh={isZh}
            />
            <PerfMetricCard
              title="GPU"
              subtitle={gpuName ?? undefined}
              color="#ff9f0a"
              stat={analysis.metrics.gpu}
              fmtAvg={(v) => fmtPct(v)}
              fmtPeak={(v) => fmtPct(v, 0)}
              spanMs={analysis.spanMs}
              isZh={isZh}
            />
            <PerfMetricCard
              title={isZh ? '显存' : 'VRAM'}
              subtitle={vramTotalMb ? `${isZh ? '共' : 'Total'} ${fmtGiBFromMiB(vramTotalMb)}` : undefined}
              color="#5e5ce6"
              stat={analysis.metrics.vram}
              fmtAvg={fmtGiBFromMiB}
              fmtPeak={fmtGiBFromMiB}
              spanMs={analysis.spanMs}
              isZh={isZh}
            />
            <PerfMetricCard
              title={isZh ? '网络下载' : 'Network Down'}
              color="#ff375f"
              stat={analysis.metrics.netRx}
              fmtAvg={fmtRateMiB}
              fmtPeak={fmtRateMiB}
              showTotal
              spanMs={analysis.spanMs}
              isZh={isZh}
            />
            <PerfMetricCard
              title={isZh ? '网络上传' : 'Network Up'}
              color="#64d2ff"
              stat={analysis.metrics.netTx}
              fmtAvg={fmtRateMiB}
              fmtPeak={fmtRateMiB}
              showTotal
              spanMs={analysis.spanMs}
              isZh={isZh}
            />
            <PerfMetricCard
              title={isZh ? '磁盘读取' : 'Disk Read'}
              color="#30d158"
              stat={analysis.metrics.diskRead}
              fmtAvg={fmtRateMiB}
              fmtPeak={fmtRateMiB}
              showTotal
              spanMs={analysis.spanMs}
              isZh={isZh}
            />
            <PerfMetricCard
              title={isZh ? '磁盘写入' : 'Disk Write'}
              color="#ffd60a"
              stat={analysis.metrics.diskWrite}
              fmtAvg={fmtRateMiB}
              fmtPeak={fmtRateMiB}
              showTotal
              spanMs={analysis.spanMs}
              isZh={isZh}
            />
            <PerfMetricCard
              title={isZh ? '扬声器' : 'Audio Output'}
              color="#af52de"
              stat={analysis.metrics.audioOut}
              fmtAvg={(v) => fmtPct(v, 0)}
              fmtPeak={(v) => fmtPct(v, 0)}
              spanMs={analysis.spanMs}
              isZh={isZh}
            />
            <PerfMetricCard
              title={isZh ? '麦克风' : 'Microphone'}
              color="#00c7be"
              stat={analysis.metrics.audioIn}
              fmtAvg={(v) => fmtPct(v, 0)}
              fmtPeak={(v) => fmtPct(v, 0)}
              spanMs={analysis.spanMs}
              isZh={isZh}
            />
            <PerfMetricCard
              title={isZh ? '电池' : 'Battery'}
              color="#34c759"
              stat={analysis.metrics.battery}
              fmtAvg={(v) => fmtPct(v, 0)}
              fmtPeak={(v) => fmtPct(v, 0)}
              spanMs={analysis.spanMs}
              isZh={isZh}
            />
          </div>
        )}

        {tab === 'media' && (
          <div className="pl-media-list">
            {analysis.mediaEntries.length === 0 ? (
              <div className="pl-insp-empty">
                <Music2 size={18} strokeWidth={1.5} style={{ opacity: 0.45, marginBottom: 6 }} />
                <div>{isZh ? '这段时间没有播放记录' : 'No media played in this range'}</div>
              </div>
            ) : (
              analysis.mediaEntries.map((m) => (
                <div key={m.key} className="pl-media-card">
                  <div className="pl-media-card__ico">
                    <Music2 size={14} strokeWidth={1.5} />
                  </div>
                  <div className="pl-media-card__body">
                    <strong className="cn-truncate st-sensitive">{m.title}</strong>
                    <span className="cn-truncate st-sensitive">
                      {[m.artist, m.album || m.appId].filter(Boolean).join(' · ') || '—'}
                    </span>
                  </div>
                  <span className="pl-media-card__dur cn-numeric">
                    {fmtPulseDuration(m.durationMs, isZh)}
                  </span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </aside>
  );
}

function PerfMetricCard({
  title,
  subtitle,
  color,
  stat,
  fmtAvg,
  fmtPeak,
  showTotal = false,
  spanMs,
  isZh,
}: {
  title: string;
  subtitle?: string;
  color: string;
  stat: MetricRangeStats;
  fmtAvg: (v: number | null) => string;
  fmtPeak: (v: number | null) => string;
  showTotal?: boolean;
  spanMs: number;
  isZh: boolean;
}) {
  const hasData = stat.average !== null && stat.coverageMs > 0;
  const covPct = spanMs > 0 ? Math.min(100, Math.round((stat.coverageMs / spanMs) * 100)) : 0;

  return (
    <div className="pl-perf-card">
      <div className="pl-perf-card__head">
        <span className="pl-track-dot" style={{ background: color }} />
        <span className="pl-perf-card__title cn-truncate">{title}</span>
        {subtitle && <span className="pl-perf-card__sub cn-truncate">{subtitle}</span>}
      </div>
      {!hasData ? (
        <div className="pl-perf-card__missing">{isZh ? '暂无数据' : 'No data'}</div>
      ) : (
        <div className="pl-perf-card__grid cn-numeric">
          <div>
            <span>{isZh ? '均值' : 'Avg'}</span>
            <strong>{fmtAvg(stat.average)}</strong>
          </div>
          <div>
            <span>{isZh ? '峰值' : 'Peak'}</span>
            <strong>{fmtPeak(stat.peak)}</strong>
          </div>
          {showTotal ? (
            <div>
              <span>{isZh ? '合计' : 'Total'}</span>
              <strong>{fmtGiBFromMiB(stat.totalMiB)}</strong>
            </div>
          ) : (
            <div>
              <span>{isZh ? '记录占比' : 'Coverage'}</span>
              <strong>{covPct}%</strong>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
