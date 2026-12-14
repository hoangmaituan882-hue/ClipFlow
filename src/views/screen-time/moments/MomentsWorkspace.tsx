// ScreenMemo 底层「动态」页（完整移植自 ScreenMemoDesktop，适配 ClipFlow 视觉体系与统一 AI 引擎）。
// 版权说明：页面结构、24h EventStrip、小时倒序列表、待归纳/流式/已归纳/失败多态卡片与右侧详情抽屉
// 适配自 ScreenMemoDesktop (AGPL-3.0-only, woijfwefw/ScreenMemoDesktop)。

import * as RadixPopover from '@radix-ui/react-popover';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronDown,
  Copy,
  GitMerge,
  LayoutList,
  Loader2,
  MessageSquareText,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Square,
  Timer,
  Trash2,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { useFluidPresence } from '@/lib/fluidSpring';
import { clipboard, screenRecord } from '@/lib/ipc';
import { assetUrl } from '@/lib/platform';
import { useSettings, useSettingsStore } from '@/lib/settings';
import type {
  DynamicsBatchStatus,
  DynamicsSegmentRow,
  SrAiSegmentRef,
  SrFrameItem,
} from '@/lib/types';
import { AutoHeight, Segmented, Switch } from '@/ui/controls';
import { notify } from '@/ui/overlays';
import { ThoughtMatrix } from '@/ui/ThoughtMatrix';

import { fallbackColorForName } from '../format';
import { useScreenTime } from '../useScreenTimeState';
import { DayflowTimelineView } from './DayflowTimelineView';
import { DynamicsDrawer } from './DynamicsDrawer';
import { DynamicsEventStrip } from './DynamicsEventStrip';
import {
  categoryLabel,
  cleanSegmentTitles,
  computeAppShares,
  coverFramesFor,
  durLabel,
  evenPick,
  fmtHm,
  framesLabel,
  groupSegmentsByHourDesc,
  isRiskyAction,
  keyActionLabel,
  parseEventVM,
  segStateOf,
  splitStreamPreview,
  type SegState,
  type StatusFilter,
} from './dynamicsModel';

interface MomentsWorkspaceProps {
  onOpenLightbox?: (frames: SrFrameItem[], index: number) => void;
  onAskSegment?: (seg: SrAiSegmentRef) => void;
  onOpenAiSettings?: () => void;
}

function segmentToRef(seg: DynamicsSegmentRow): SrAiSegmentRef {
  const vm = parseEventVM(seg);
  return {
    id: seg.id,
    dayKey: seg.dayKey,
    startMs: seg.startMs,
    endMs: seg.endMs,
    title:
      vm?.title ||
      seg.apps
        .slice(0, 2)
        .map((a) => a.displayName)
        .join(' · ') ||
      `${fmtHm(seg.startMs)}–${fmtHm(seg.endMs)}`,
  };
}

const SegmentCard = memo(function SegmentCard({
  seg,
  state,
  open,
  selected,
  streamingText,
  aiReady,
  busy,
  isZh,
  onSelect,
  onToggleOpen,
  onSummarize,
  onDelete,
  onAskAi,
  onOpenFrame,
}: {
  seg: DynamicsSegmentRow;
  state: SegState;
  open: boolean;
  selected: boolean;
  streamingText?: string;
  aiReady: boolean;
  busy: boolean;
  isZh: boolean;
  onSelect: (id: number) => void;
  onToggleOpen: (id: number) => void;
  onSummarize: (seg: DynamicsSegmentRow) => void;
  onDelete: (seg: DynamicsSegmentRow) => void;
  onAskAi: (seg: DynamicsSegmentRow) => void;
  onOpenFrame: (seg: DynamicsSegmentRow, frame: SrFrameItem) => void;
}) {
  const doneLike = state === 'done' || state === 'merging';
  const vm = useMemo(() => (doneLike ? parseEventVM(seg) : null), [doneLike, seg]);
  const shares = useMemo(() => computeAppShares(seg), [seg]);
  const titles = useMemo(() => cleanSegmentTitles(seg, 3), [seg]);
  const covers = useMemo(() => coverFramesFor(vm, seg.samples, 3), [seg.samples, vm]);
  const pendingThumbs = useMemo(() => evenPick(seg.samples, 3), [seg.samples]);

  const stop = (fn: () => void) => (e: MouseEvent) => {
    e.stopPropagation();
    fn();
  };

  const isExpandedCard = ((doneLike && vm !== null) && open) || state === 'running';

  // ── 展开态日记卡片（已归纳 / 流式归纳中） ──
  const cardContent = (() => {
    if (isExpandedCard) {
      const live = state === 'running' ? splitStreamPreview(streamingText) : null;
      const title = live ? live.title || (isZh ? '归纳中' : 'Summarizing') : vm?.title ?? '';
      const narrative = live ? live.body : (vm?.narrative.join(' ') ?? '');
      const tags = vm
        ? vm.categories
            .map((c) => categoryLabel(c, isZh))
            .filter((lbl) => lbl && !title.includes(lbl))
            .slice(0, 3)
            .join(' · ')
        : '';
      const mergedCount = vm && vm.originals.length > 0 ? vm.originals.length : seg.merged ? 2 : 0;

      return (
        <div
          className={`st-dy-card is-open is-${state}${selected ? ' is-selected' : ''}`}
          onClick={() => onSelect(seg.id)}
        >
          {/* 左：时间槽 + 应用图标 + 合并标记 */}
          <div className="st-dy-gut cn-numeric">
            <span className="st-dy-t0">{fmtHm(seg.startMs)}</span>
            <span className="st-dy-t1">– {fmtHm(seg.endMs)}</span>
            <span className="st-dy-dur">{durLabel(seg.startMs, seg.endMs, isZh)}</span>
            {shares.length > 0 && (
              <span className="st-dy-gut-icons">
                {shares.slice(0, 3).map((sh) => {
                  const src = assetUrl(sh.iconRelPath);
                  return (
                    <span
                      key={sh.exeKey}
                      className="st-dy-app-ico"
                      title={`${sh.displayName} ${sh.pct}%`}
                      style={{
                        background: src ? 'transparent' : sh.dominantColor || fallbackColorForName(sh.displayName),
                      }}
                    >
                      {src ? <img src={src} alt="" decoding="async" /> : sh.displayName.slice(0, 1).toUpperCase()}
                    </span>
                  );
                })}
              </span>
            )}
            {mergedCount > 0 && (
              <span
                className="st-dy-merge-chip"
                title={seg.mergeDecisionReason ?? undefined}
              >
                <GitMerge size={11} />
                <span>{isZh ? `合并 ${mergedCount} 段` : `${mergedCount}×`}</span>
              </span>
            )}
          </div>

          {/* 中：标题 + 叙事 + 时间节点芯片 + 敏感操作 */}
          <div className="st-dy-body">
            <div className="st-dy-hd">
              <strong className="st-dy-ttl st-sensitive">{title}</strong>
              {tags && <span className="st-dy-tags">{tags}</span>}
            </div>

            {live ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <ThoughtMatrix
                  active
                  size="sm"
                  liveVerb={isZh ? '归纳中' : 'Summarizing'}
                  statusText={
                    live.title
                      ? isZh
                        ? `正在整理「${live.title}」…`
                        : `Drafting "${live.title}"…`
                      : isZh
                        ? `正在分析 ${seg.frameCount} 帧截图与窗口活动…`
                        : `Analyzing ${seg.frameCount} frames & activity…`
                  }
                  seed={`dy-seg-${seg.id}`}
                />
                {narrative && (
                  <p className="st-dy-nar is-stream">
                    {narrative}
                    <span className="st-dy-caret" aria-hidden="true" />
                  </p>
                )}
              </div>
            ) : (
              narrative && <p className="st-dy-nar st-sensitive">{narrative}</p>
            )}

            {vm && vm.chips.length > 0 && (
              <div className="st-dy-chips">
                {vm.chips.slice(0, 5).map((chip) => (
                  <button
                    key={chip.stepIndex}
                    type="button"
                    className="st-dy-chip"
                    onClick={stop(() => onSelect(seg.id))}
                  >
                    <time className="cn-numeric">{fmtHm(chip.atMs)}</time>
                    <span className="st-sensitive">{chip.label}</span>
                  </button>
                ))}
              </div>
            )}

            {vm && vm.flags.length > 0 && (
              <div className={`st-dy-flags${vm.flags.some((f) => isRiskyAction(f.type)) ? ' is-risky' : ''}`}>
                <span className="st-dy-flags__lb">
                  <ShieldAlert size={12} />
                  <b>{isZh ? '敏感操作' : 'Sensitive'}</b>
                </span>
                {vm.flags.slice(0, 3).map((f, i) => (
                  <span key={i} className="st-dy-flags__item st-sensitive">
                    {i > 0 && ' · '}
                    {f.timeMs !== null && <time className="cn-numeric">{fmtHm(f.timeMs)} </time>}
                    {f.detail || keyActionLabel(f.type, isZh)}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* 右：代表截图 1+2 拼贴 */}
          {covers.length > 0 && (
            <div className="st-dy-shots">
              {covers[0] && (
                <button
                  type="button"
                  className="st-dy-thumb is-cover"
                  onClick={stop(() => onOpenFrame(seg, covers[0]!))}
                  title={`${fmtHm(covers[0].tsMs)} · ${covers[0].appName}`}
                >
                  <img src={assetUrl(covers[0].relPath)} alt="" loading="lazy" decoding="async" className="st-sensitive" />
                  {covers.length === 1 && seg.samplesTotal > 1 && (
                    <span className="st-dy-plus cn-numeric">+{seg.samplesTotal - 1}</span>
                  )}
                </button>
              )}
              {covers.length > 1 && (
                <div className="st-dy-shots-side">
                  {covers.slice(1, 3).map((f, idx, arr) => (
                    <button
                      key={f.id}
                      type="button"
                      className="st-dy-thumb"
                      onClick={stop(() => onOpenFrame(seg, f))}
                      title={`${fmtHm(f.tsMs)} · ${f.appName}`}
                    >
                      <img src={assetUrl(f.relPath)} alt="" loading="lazy" decoding="async" className="st-sensitive" />
                      {idx === arr.length - 1 && seg.samplesTotal > covers.length && (
                        <span className="st-dy-plus cn-numeric">+{seg.samplesTotal - covers.length}</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 右侧悬停操作列 */}
          <div className="st-dy-ctl">
            {state === 'running' || state === 'merging' ? (
              <Loader2 size={14} className="st-dy-spin" />
            ) : (
              <>
                <button
                  type="button"
                  className="st-dy-ib is-open"
                  title={isZh ? '收起为单行' : 'Collapse'}
                  aria-label={isZh ? '收起' : 'Collapse'}
                  onClick={stop(() => onToggleOpen(seg.id))}
                >
                  <ChevronDown size={15} />
                </button>
                <button
                  type="button"
                  className={`st-dy-ib${selected ? ' is-on' : ''}`}
                  title={selected ? (isZh ? '关闭详情' : 'Close details') : isZh ? '查看详情' : 'Open details'}
                  onClick={stop(() => onSelect(seg.id))}
                >
                  {selected ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
                </button>
                <button
                  type="button"
                  className="st-dy-ib"
                  title={isZh ? '就这段动态问 AI' : 'Ask AI'}
                  onClick={stop(() => onAskAi(seg))}
                >
                  <MessageSquareText size={14} />
                </button>
                <button
                  type="button"
                  className="st-dy-ib is-del"
                  title={isZh ? '删除这一段' : 'Delete'}
                  onClick={stop(() => onDelete(seg))}
                >
                  <Trash2 size={14} />
                </button>
              </>
            )}
          </div>
        </div>
      );
    }

    // ── 收起态已归纳单行 ──
    if (doneLike && vm) {
      const firstSentence = (vm.narrative[0] ?? '').replace(/\s+/g, ' ').trim();
      const tags = vm.categories
        .map((c) => categoryLabel(c, isZh))
        .filter((lbl) => lbl && !vm.title.includes(lbl))
        .slice(0, 2)
        .join(' · ');

      return (
        <div
          className={`st-dy-card is-row is-done${selected ? ' is-selected' : ''}`}
          onClick={() => onSelect(seg.id)}
        >
          <div className="st-dy-gut cn-numeric">
            <span className="st-dy-t0">{fmtHm(seg.startMs)}</span>
            <span className="st-dy-t1">– {fmtHm(seg.endMs)}</span>
          </div>

          <div className="st-dy-row-body">
            <div className="st-dy-cl1">
              <strong className="st-dy-ttl st-sensitive">{vm.title}</strong>
              {firstSentence && <span className="st-dy-excerpt st-sensitive">{firstSentence}</span>}
            </div>
            <div className="st-dy-cl2 cn-numeric">
              <span>{durLabel(seg.startMs, seg.endMs, isZh)}</span>
              {seg.frameCount > 0 && <span> · {framesLabel(seg.frameCount, isZh)}</span>}
              {tags && <span> · {tags}</span>}
              {seg.merged && <span> · {isZh ? `合并 ${Math.max(2, vm.originals.length)} 段` : 'Merged'}</span>}
              {vm.flags.length > 0 && (
                <span className="st-dy-warn-inline">
                  {' '}
                  · {isZh ? `敏感操作 ${vm.flags.length}` : `${vm.flags.length} flags`}
                </span>
              )}
            </div>
          </div>

          {covers.length > 0 && (
            <div className="st-dy-minis">
              {covers.slice(0, 3).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className="st-dy-mini-thumb"
                  onClick={stop(() => onOpenFrame(seg, f))}
                  title={`${fmtHm(f.tsMs)} · ${f.appName}`}
                >
                  <img src={assetUrl(f.relPath)} alt="" loading="lazy" decoding="async" className="st-sensitive" />
                </button>
              ))}
            </div>
          )}

          <div className="st-dy-ctl">
            <button
              type="button"
              className="st-dy-ib"
              title={isZh ? '展开卡片' : 'Expand'}
              onClick={stop(() => onToggleOpen(seg.id))}
            >
              <ChevronDown size={15} />
            </button>
            <button
              type="button"
              className="st-dy-ib"
              title={isZh ? '问 AI' : 'Ask AI'}
              onClick={stop(() => onAskAi(seg))}
            >
              <MessageSquareText size={14} />
            </button>
            <button
              type="button"
              className="st-dy-ib is-del"
              title={isZh ? '删除这一段' : 'Delete'}
              onClick={stop(() => onDelete(seg))}
            >
              <Trash2 size={14} />
            </button>
          </div>
        </div>
      );
    }

    // ── 待归纳 / 排队中 / 失败单行（严格复刻 ScreenMemo 截图布局） ──
    const isFailed = state === 'failed';
    const errLine = (seg.error ?? '').split(/\r?\n/)[0]?.trim() || (isZh ? '归纳失败' : 'Failed');
    const sharesLine = shares
      .slice(0, 3)
      .map((s) => `${s.displayName} ${s.pct}%`)
      .join(' · ');
    const extraApps = Math.max(0, shares.length - 3);

    return (
      <div
        className={`st-dy-card is-row is-${state}${selected ? ' is-selected' : ''}`}
        onClick={() => onSelect(seg.id)}
      >
        <div className="st-dy-gut cn-numeric">
          <span className="st-dy-t0">{fmtHm(seg.startMs)}</span>
          <span className="st-dy-t1">– {fmtHm(seg.endMs)}</span>
        </div>

        <div className="st-dy-row-body">
          <div className="st-dy-cl1">
            {isFailed ? (
              <>
                <span className="st-dy-stl is-fail">
                  <i aria-hidden="true" />
                  {isZh ? '归纳失败' : 'Failed'}
                </span>
                <span className="st-dy-err-inline" title={seg.error ?? undefined}>
                  {errLine}
                </span>
              </>
            ) : (
              <>
                <span className={`st-dy-stl is-pend${state === 'queued' ? ' is-queued' : ''}`}>
                  <i aria-hidden="true" />
                  {state === 'queued' ? (isZh ? '排队中' : 'Queued') : isZh ? '待归纳' : 'Pending'}
                </span>
                <span className="st-dy-meta cn-numeric">
                  {durLabel(seg.startMs, seg.endMs, isZh)}
                  {seg.frameCount > 0 ? ` · ${framesLabel(seg.frameCount, isZh)}` : ''}
                </span>
              </>
            )}
          </div>

          <div className="st-dy-cl2 st-sensitive">
            {sharesLine && (
              <span className="st-dy-shares">
                {sharesLine}
                {extraApps > 0 ? ` · +${extraApps}` : ''}
              </span>
            )}
            {titles.length > 0 && (
              <span className="st-dy-wins">
                {sharesLine ? ' · ' : ''}
                {isZh ? '窗口：' : 'Windows: '}
                {titles.join('、')}
              </span>
            )}
          </div>
        </div>

        {pendingThumbs.length > 0 && (
          <div className="st-dy-minis">
            {pendingThumbs.map((f) => (
              <button
                key={f.id}
                type="button"
                className="st-dy-mini-thumb"
                onClick={stop(() => onOpenFrame(seg, f))}
                title={`${fmtHm(f.tsMs)} · ${f.appName}`}
              >
                <img src={assetUrl(f.relPath)} alt="" loading="lazy" decoding="async" className="st-sensitive" />
              </button>
            ))}
          </div>
        )}

        <div className="st-dy-ctl">
          {isFailed ? (
            <button
              type="button"
              className="st-dy-mini-btn"
              disabled={busy || !aiReady}
              onClick={stop(() => onSummarize(seg))}
            >
              <RotateCcw size={12} />
              <span>{isZh ? '重试' : 'Retry'}</span>
            </button>
          ) : (
            state === 'pending' &&
            aiReady &&
            !busy && (
              <button
                type="button"
                className="st-dy-mini-btn"
                onClick={stop(() => onSummarize(seg))}
              >
                {isZh ? '立即归纳' : 'Summarize'}
              </button>
            )
          )}
          <button
            type="button"
            className="st-dy-ib"
            title={isZh ? '问 AI' : 'Ask AI'}
            onClick={stop(() => onAskAi(seg))}
          >
            <MessageSquareText size={14} />
          </button>
          {state !== 'queued' && (
            <button
              type="button"
              className="st-dy-ib is-del"
              title={isZh ? '删除这一段' : 'Delete'}
              onClick={stop(() => onDelete(seg))}
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </div>
    );
  })();

  return (
    <li className="st-dy-li" id={`dy-row-${seg.id}`} data-hour={new Date(seg.startMs).getHours()}>
      <AutoHeight>{cardContent}</AutoHeight>
    </li>
  );
});

type MomentsViewMode = 'dayflow' | 'stream';
const MOMENTS_VIEW_KEY = 'clipflow.screenTime.momentsViewMode.v1';

function loadMomentsViewMode(): MomentsViewMode {
  try {
    return window.localStorage.getItem(MOMENTS_VIEW_KEY) === 'stream' ? 'stream' : 'dayflow';
  } catch {
    return 'dayflow';
  }
}

/** 按日期过滤批次进度，防止某日后台归纳进度泄露到另一日期页面（P2-09）。 */
export function filterDynamicsBatchForDay(
  batch: DynamicsBatchStatus | null | undefined,
  dayKey: string,
): DynamicsBatchStatus | null {
  if (!batch) return null;
  if (batch.dayKey && batch.dayKey !== dayKey) return null;
  return batch;
}

/** 根据当前视图模式统一抽屉数据源与上下条导航池，防止流视图残留筛选导致 Dayflow 抽屉无法打开（B5 / P2-09）。 */
export function resolveDrawerPool(
  viewMode: MomentsViewMode,
  segments: readonly DynamicsSegmentRow[],
  filtered: readonly DynamicsSegmentRow[],
): readonly DynamicsSegmentRow[] {
  return viewMode === 'dayflow' ? segments : filtered;
}

export function MomentsWorkspace({
  onOpenLightbox,
  onAskSegment,
  onOpenAiSettings,
}: MomentsWorkspaceProps) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();
  const settings = useSettings();
  const updateSettings = useSettingsStore((s) => s.update);

  const [viewMode, setViewMode] = useState<MomentsViewMode>(loadMomentsViewMode);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [collapsedByDay, setCollapsedByDay] = useState<Record<string, Set<number>>>({});
  const [allCollapsedByDay, setAllCollapsedByDay] = useState<Record<string, boolean>>({});
  const [activeHour, setActiveHour] = useState<number | null>(null);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [liveBatchByDay, setLiveBatchByDay] = useState<Record<string, DynamicsBatchStatus>>({});

  const liveBatch = liveBatchByDay[st.dayKey] ?? null;
  const collapsedIds = useMemo(() => collapsedByDay[st.dayKey] ?? new Set<number>(), [collapsedByDay, st.dayKey]);
  const allCollapsed = Boolean(allCollapsedByDay[st.dayKey]);

  const { data: snapshot, isLoading, refetch } = useQuery({
    queryKey: ['sr-dynamics-day', st.dayKey],
    queryFn: () => screenRecord.dynamicsDay(st.dayKey, true),
    refetchInterval: liveBatch?.running ? 4_000 : 25_000,
  });

  useEffect(() => {
    const matched = filterDynamicsBatchForDay(snapshot?.batch, st.dayKey);
    if (matched) {
      setLiveBatchByDay((prev) => ({ ...prev, [st.dayKey]: matched }));
    }
  }, [snapshot?.batch, st.dayKey]);

  useEvent('screen-record-dynamics-progress', (progress) => {
    const targetDay = progress.dayKey || st.dayKey;
    setLiveBatchByDay((prev) => ({ ...prev, [targetDay]: progress }));
    if (!progress.running) {
      void qc.invalidateQueries({ queryKey: ['sr-dynamics-day', targetDay] });
    }
  });

  useEvent('screen-record-changed', (scope) => {
    if (scope && scope !== 'events' && scope !== 'sessions' && scope !== 'apps' && scope !== 'frames') {
      return;
    }
    void qc.invalidateQueries({ queryKey: ['sr-dynamics-day', st.dayKey] });
  });

  // 切日期时清除选中抽屉与活跃小时（折叠态与批处理进度按 dayKey 独立隔离，P2-09）
  useEffect(() => {
    setSelectedId(null);
    setActiveHour(null);
  }, [st.dayKey]);

  const segments = useMemo(() => snapshot?.segments ?? [], [snapshot?.segments]);
  const aiReady = snapshot?.aiReady ?? false;
  const batch = liveBatch ?? filterDynamicsBatchForDay(snapshot?.batch, st.dayKey);
  const busy = Boolean(batch?.running);

  // 状态统计
  const stats = useMemo(() => {
    let done = 0;
    let pending = 0;
    let failed = 0;
    let totalFrames = 0;
    for (const seg of segments) {
      totalFrames += Math.max(0, seg.frameCount);
      const s = segStateOf(seg, batch);
      if (s === 'done' || s === 'merging') done += 1;
      else if (s === 'failed') failed += 1;
      else pending += 1;
    }
    return { total: segments.length, done, pending, failed, totalFrames };
  }, [batch, segments]);

  const filtered = useMemo(() => {
    const q = st.searchQuery.trim().toLowerCase();
    return segments.filter((seg) => {
      const state = segStateOf(seg, batch);
      if (statusFilter === 'done' && state !== 'done' && state !== 'merging') return false;
      if (statusFilter === 'pending' && state !== 'pending' && state !== 'queued' && state !== 'running') {
        return false;
      }
      if (statusFilter === 'failed' && state !== 'failed') return false;
      if (!q) return true;
      const vm = parseEventVM(seg);
      return (
        (vm?.title.toLowerCase().includes(q) ?? false) ||
        (vm?.narrative.some((p) => p.toLowerCase().includes(q)) ?? false) ||
        seg.apps.some((a) => a.displayName.toLowerCase().includes(q)) ||
        seg.titles.some((t) => t.title.toLowerCase().includes(q))
      );
    });
  }, [batch, segments, st.searchQuery, statusFilter]);

  const hourGroups = useMemo(() => groupSegmentsByHourDesc(filtered), [filtered]);
  const drawerPool = useMemo(
    () => resolveDrawerPool(viewMode, segments, filtered),
    [viewMode, segments, filtered],
  );
  const selectedIndex = selectedId !== null ? drawerPool.findIndex((s) => s.id === selectedId) : -1;
  const selectedSeg = selectedIndex >= 0 ? drawerPool[selectedIndex] ?? null : null;

  const drawerOpen = Boolean(selectedSeg);
  const drawerPresence = useFluidPresence(drawerOpen, 165);
  const lastDrawerRef = useRef<{ seg: DynamicsSegmentRow; index: number } | null>(null);
  if (selectedSeg) lastDrawerRef.current = { seg: selectedSeg, index: selectedIndex };
  const shownDrawer = selectedSeg ? { seg: selectedSeg, index: selectedIndex } : lastDrawerRef.current;

  const canForceMergeSelected = useMemo(() => {
    if (!selectedSeg || selectedSeg.status !== 'completed') return false;
    return segments.some((s) => s.id !== selectedSeg.id && s.status === 'completed' && s.startMs < selectedSeg.startMs);
  }, [segments, selectedSeg]);

  const handleSelect = useCallback((id: number) => {
    setSelectedId((cur) => (cur === id ? null : id));
  }, []);

  const handleStripSelect = useCallback(
    (seg: DynamicsSegmentRow) => {
      setStatusFilter('all');
      if (viewMode === 'stream' && st.searchQuery.trim() && !filtered.some((s) => s.id === seg.id)) {
        st.setSearchQuery('');
      }
      setSelectedId(seg.id);
      setActiveHour(new Date(seg.startMs).getHours());
      requestAnimationFrame(() => {
        document.getElementById(`dy-row-${seg.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    },
    [viewMode, st, filtered],
  );

  const handleToggleOpen = useCallback(
    (id: number) => {
      const dk = st.dayKey;
      setAllCollapsedByDay((prev) => ({ ...prev, [dk]: false }));
      setCollapsedByDay((prev) => {
        const next = new Set(prev[dk] ?? []);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return { ...prev, [dk]: next };
      });
    },
    [st.dayKey],
  );

  const handleToggleAllCollapse = () => {
    const dk = st.dayKey;
    if (allCollapsed) {
      setAllCollapsedByDay((prev) => ({ ...prev, [dk]: false }));
      setCollapsedByDay((prev) => ({ ...prev, [dk]: new Set() }));
    } else {
      setAllCollapsedByDay((prev) => ({ ...prev, [dk]: true }));
      setCollapsedByDay((prev) => ({ ...prev, [dk]: new Set(segments.map((s) => s.id)) }));
    }
  };

  const handleRunBatch = async (rebuild = false) => {
    if (!aiReady) {
      onOpenAiSettings?.();
      return;
    }
    try {
      const next = await screenRecord.dynamicsRun({ dayKey: st.dayKey, rebuild });
      setLiveBatchByDay((prev) => ({ ...prev, [next.dayKey || st.dayKey]: next }));
      if (next.running) {
        notify.info(
          rebuild
            ? isZh
              ? `开始重建当日 ${next.total} 段动态`
              : `Rebuilding ${next.total} segments`
            : isZh
              ? `开始补全 ${next.total} 段待归纳动态`
              : `Summarizing ${next.total} pending segments`,
        );
      } else {
        notify.info(isZh ? '当日已全部归纳完成' : 'All segments already summarized');
      }
    } catch (err) {
      notify.error(err);
    }
  };

  const handleRunSingle = useCallback(
    async (seg: DynamicsSegmentRow) => {
      if (!aiReady) {
        onOpenAiSettings?.();
        return;
      }
      try {
        const next = await screenRecord.dynamicsRun({ dayKey: seg.dayKey, segmentIds: [seg.id] });
        setLiveBatchByDay((prev) => ({ ...prev, [next.dayKey || seg.dayKey]: next }));
      } catch (err) {
        notify.error(err);
      }
    },
    [aiReady, onOpenAiSettings],
  );

  const handleCancelBatch = async () => {
    try {
      await screenRecord.dynamicsCancel();
      notify.info(isZh ? '已请求停止当前归纳任务' : 'Cancelling summarization');
    } catch (err) {
      notify.error(err);
    }
  };

  const handleDeleteSeg = useCallback(
    async (seg: DynamicsSegmentRow) => {
      try {
        await screenRecord.dynamicsDelete(seg.id);
        if (selectedId === seg.id) setSelectedId(null);
        await qc.invalidateQueries({ queryKey: ['sr-dynamics-day', st.dayKey] });
        notify.success(isZh ? '已删除该段动态' : 'Segment deleted');
      } catch (err) {
        notify.error(err);
      }
    },
    [isZh, qc, selectedId, st.dayKey],
  );

  const handleForceMerge = useCallback(
    async (seg: DynamicsSegmentRow) => {
      try {
        const mergedInto = await screenRecord.dynamicsForceMerge(seg.id);
        if (mergedInto) {
          setSelectedId(mergedInto);
          await qc.invalidateQueries({ queryKey: ['sr-dynamics-day', st.dayKey] });
          notify.success(isZh ? '已将相邻两段合并为同一事件' : 'Segments merged');
        } else {
          notify.info(isZh ? '前面没有可合并的已归纳段' : 'No previous summarized segment to merge');
        }
      } catch (err) {
        notify.error(err);
      }
    },
    [isZh, qc, st.dayKey],
  );

  const handleOpenFrame = useCallback(
    async (seg: DynamicsSegmentRow, frame: SrFrameItem) => {
      if (!onOpenLightbox) return;
      try {
        const all = await screenRecord.dynamicsFrames(seg.id);
        const pool = all.length > 0 ? all : seg.samples;
        const idx = Math.max(0, pool.findIndex((f) => f.id === frame.id));
        onOpenLightbox(pool, idx);
      } catch {
        const idx = Math.max(0, seg.samples.findIndex((f) => f.id === frame.id));
        onOpenLightbox(seg.samples, idx);
      }
    },
    [onOpenLightbox],
  );

  const handleAskAi = useCallback(
    (seg: DynamicsSegmentRow) => {
      onAskSegment?.(segmentToRef(seg));
    },
    [onAskSegment],
  );

  const handleCopyStandup = async () => {
    try {
      const md = await screenRecord.standupMd(st.dayKey);
      await clipboard.copyText(md);
      notify.success(isZh ? 'Markdown 日报已复制到剪贴板' : 'Markdown standup copied');
    } catch (err) {
      notify.error(err);
    }
  };

  const srCfg = settings?.screenRecord;
  const segDurSecs = srCfg?.segmentDurationSecs ?? 300;
  const sampleIvSecs = srCfg?.segmentSampleIntervalSecs ?? 20;
  const autoSum = srCfg?.autoSummarize ?? false;
  const mergeOn = srCfg?.mergeEnabled ?? true;

  const updateSrSetting = async (patch: (draft: NonNullable<typeof settings>['screenRecord']) => void) => {
    if (!settings) return;
    try {
      await updateSettings((d) => {
        patch(d.screenRecord);
      });
      await refetch();
    } catch (err) {
      notify.error(err);
    }
  };

  const handleSetViewMode = (mode: MomentsViewMode) => {
    setViewMode(mode);
    try {
      window.localStorage.setItem(MOMENTS_VIEW_KEY, mode);
    } catch {
      /* ignore */
    }
  };

  const allPendingNoAi = !aiReady && stats.done === 0 && stats.total > 0;
  const malformedCount = snapshot?.malformedCount ?? 0;
  const [resettingMalformed, setResettingMalformed] = useState(false);

  const handleResetMalformed = async (rerunAfter: boolean) => {
    if (resettingMalformed) return;
    setResettingMalformed(true);
    try {
      const n = await screenRecord.dynamicsResetMalformed(st.dayKey);
      await qc.invalidateQueries({ queryKey: ['sr-dynamics-day', st.dayKey] });
      if (n > 0) {
        notify.success(
          isZh ? `已清理 ${n} 条异常归纳片段` : `Reset ${n} malformed segment(s)`,
        );
        if (rerunAfter && aiReady) {
          const next = await screenRecord.dynamicsRun({ dayKey: st.dayKey, rebuild: false });
          setLiveBatchByDay((prev) => ({ ...prev, [next.dayKey || st.dayKey]: next }));
        }
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setResettingMalformed(false);
    }
  };
  const progressPct =
    batch && batch.total > 0 ? Math.min(100, Math.round(((batch.done + batch.failed) / batch.total) * 100)) : 0;

  return (
    <div className={`st-dy-page${selectedSeg ? ' has-drawer' : ''}`}>
      <div className="st-dy-main">
        {/* 顶部 24 小时分段活动分布条（ScreenMemo EventStrip） */}
        <DynamicsEventStrip
          dayKey={st.dayKey}
          segments={segments}
          selectedId={selectedId}
          activeHour={activeHour}
          batch={batch}
          isZh={isZh}
          onSelect={handleStripSelect}
        />

        {/* 状态筛选与操作条（支持 Dayflow「自动时间线」× ScreenMemo「动态流」一键切换） */}
        <div className="st-dy-bar">
          <div className="st-dy-bar__left">
            <div className="st-apps-view-switch" role="tablist" aria-label={isZh ? '动态视图模式' : 'Timeline view mode'}>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'dayflow'}
                className={`st-apps-view-btn${viewMode === 'dayflow' ? ' is-active' : ''}`}
                onClick={() => handleSetViewMode('dayflow')}
              >
                <Timer size={12.5} />
                <span>{isZh ? '自动时间线' : 'Timeline'}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === 'stream'}
                className={`st-apps-view-btn${viewMode === 'stream' ? ' is-active' : ''}`}
                onClick={() => handleSetViewMode('stream')}
              >
                <LayoutList size={12.5} />
                <span>{isZh ? '动态流' : 'Stream'}</span>
              </button>
            </div>

            {viewMode === 'stream' &&
              (allPendingNoAi ? (
                <span className="st-dy-bar__summary">
                  {isZh
                    ? `${stats.total} 段全部待归纳 · AI 未配置`
                    : `All ${stats.total} segments pending · AI not configured`}
                </span>
              ) : (
                <div className="st-dy-tabs" role="tablist" aria-label={isZh ? '按状态筛选' : 'Filter by status'}>
                  {(
                    [
                      { id: 'all', label: isZh ? '全部' : 'All', count: stats.total },
                      { id: 'done', label: isZh ? '已归纳' : 'Done', count: stats.done },
                      { id: 'pending', label: isZh ? '待归纳' : 'Pending', count: stats.pending },
                      ...(stats.failed > 0 ? [{ id: 'failed', label: isZh ? '失败' : 'Failed', count: stats.failed }] : []),
                    ] as { id: StatusFilter; label: string; count: number }[]
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={statusFilter === tab.id}
                      className={`st-dy-tab${statusFilter === tab.id ? ' is-on' : ''}`}
                      onClick={() => setStatusFilter(tab.id)}
                    >
                      <span>{tab.label}</span>
                      <em className="cn-numeric">{tab.count}</em>
                    </button>
                  ))}
                </div>
              ))}
          </div>

          <div className="st-dy-bar__right">
            <span className="st-dy-bar__stat cn-numeric">
              {isZh
                ? `${stats.total} 段${stats.totalFrames > 0 ? ` · ${stats.totalFrames.toLocaleString()} 帧` : ''}`
                : `${stats.total} segs${stats.totalFrames > 0 ? ` · ${stats.totalFrames.toLocaleString()} frames` : ''}`}
            </span>

            {stats.done > 0 && (
              <button
                type="button"
                className="st-dy-ghost-btn"
                onClick={handleToggleAllCollapse}
              >
                {allCollapsed ? (isZh ? '全部展开' : 'Expand all') : isZh ? '全部收起' : 'Collapse all'}
              </button>
            )}

            <button
              type="button"
              className="st-dy-ghost-btn"
              onClick={() => void handleCopyStandup()}
              title={isZh ? '复制今日 Markdown 站会日报' : 'Copy Markdown standup'}
            >
              <Copy size={12} />
              <span>{isZh ? '日报' : 'Standup'}</span>
            </button>

            {/* 归纳参数快捷弹层（复用 Radix Popover + 单层 .cn-popover.cn-glass-thick + Switch / Segmented） */}
            <RadixPopover.Root open={prefsOpen} onOpenChange={setPrefsOpen}>
              <RadixPopover.Trigger asChild>
                <button
                  type="button"
                  className={`st-icon-btn${prefsOpen ? ' is-active' : ''}`}
                  style={{ width: 28, height: 28 }}
                  title={isZh ? '动态分段与归纳设置' : 'Dynamics settings'}
                  aria-label={isZh ? '动态设置' : 'Dynamics settings'}
                >
                  <SlidersHorizontal size={14} strokeWidth={1.5} />
                </button>
              </RadixPopover.Trigger>
              <RadixPopover.Portal>
                <RadixPopover.Content
                  className="cn-popover cn-glass-thick st-dy-prefs-pop"
                  align="end"
                  sideOffset={6}
                  collisionPadding={10}
                >
                  <div className="st-dy-prefs-row">
                    <span>{isZh ? '分段窗口' : 'Window'}</span>
                    <Segmented
                      value={String(segDurSecs)}
                      onChange={(v) =>
                        void updateSrSetting((d) => {
                          d.segmentDurationSecs = Number(v);
                        })
                      }
                      options={[300, 900, 1800].map((sec) => ({
                        value: String(sec),
                        label: `${sec / 60}m`,
                      }))}
                    />
                  </div>
                  <div className="st-dy-prefs-row">
                    <span>{isZh ? '采样间隔' : 'Sample'}</span>
                    <Segmented
                      value={String(sampleIvSecs)}
                      onChange={(v) =>
                        void updateSrSetting((d) => {
                          d.segmentSampleIntervalSecs = Number(v);
                        })
                      }
                      options={[10, 20, 30].map((sec) => ({
                        value: String(sec),
                        label: `${sec}s`,
                      }))}
                    />
                  </div>
                  <div className="st-dy-prefs-check">
                    <span>{isZh ? '后台自动归纳新时段' : 'Auto-summarize new segments'}</span>
                    <Switch
                      size="sm"
                      checked={autoSum}
                      label={isZh ? '后台自动归纳新时段' : 'Auto-summarize new segments'}
                      onChange={(v) =>
                        void updateSrSetting((d) => {
                          d.autoSummarize = v;
                        })
                      }
                    />
                  </div>
                  <div className="st-dy-prefs-check">
                    <span>{isZh ? '自动合并连续同一事件' : 'Auto-merge continuous events'}</span>
                    <Switch
                      size="sm"
                      checked={mergeOn}
                      label={isZh ? '自动合并连续同一事件' : 'Auto-merge continuous events'}
                      onChange={(v) =>
                        void updateSrSetting((d) => {
                          d.mergeEnabled = v;
                        })
                      }
                    />
                  </div>
                  <div className="st-dy-prefs-foot">
                    <button
                      type="button"
                      className="st-dy-link-btn"
                      onClick={() => {
                        setPrefsOpen(false);
                        onOpenAiSettings?.();
                      }}
                    >
                      <Settings2 size={12} strokeWidth={1.5} />
                      <span>{isZh ? '完整 AI 与模型设置…' : 'Full AI settings…'}</span>
                    </button>
                    {aiReady && !busy && stats.total > 0 && (
                      <button
                        type="button"
                        className="st-dy-link-btn"
                        onClick={() => {
                          setPrefsOpen(false);
                          void handleRunBatch(true);
                        }}
                      >
                        <RefreshCw size={12} strokeWidth={1.5} />
                        <span>{isZh ? '重建本日' : 'Rebuild day'}</span>
                      </button>
                    )}
                  </div>
                </RadixPopover.Content>
              </RadixPopover.Portal>
            </RadixPopover.Root>

            {/* 主按钮：配置 AI / 停止 / 补全 / 重建 */}
            {!aiReady ? (
              <button
                type="button"
                className="st-dy-primary-btn"
                onClick={() => onOpenAiSettings?.()}
              >
                {isZh ? '配置 AI' : 'Configure AI'}
              </button>
            ) : busy ? (
              <button
                type="button"
                className="st-dy-primary-btn is-stop"
                onClick={() => void handleCancelBatch()}
              >
                <Square size={11} fill="currentColor" />
                <span>{isZh ? '停止' : 'Stop'}</span>
              </button>
            ) : stats.pending + stats.failed > 0 ? (
              <button
                type="button"
                className="st-dy-primary-btn"
                onClick={() => void handleRunBatch(false)}
              >
                <Sparkles size={13} />
                <span>
                  {isZh ? `补全 (${stats.pending + stats.failed})` : `Summarize (${stats.pending + stats.failed})`}
                </span>
              </button>
            ) : (
              <button
                type="button"
                className="st-dy-primary-btn is-subtle"
                disabled={stats.total === 0}
                onClick={() => void handleRunBatch(true)}
              >
                <RefreshCw size={12} />
                <span>{isZh ? '重建' : 'Rebuild'}</span>
              </button>
            )}
          </div>
        </div>

        {/* 检测到历史思考链泄露/格式异常的伪成功动态时，给出温和一键重置重跑条 */}
        {malformedCount > 0 && !busy && (
          <div className="st-dy-malformed-bar">
            <span>
              {isZh
                ? `检测到 ${malformedCount} 条历史异常归纳（混入思考草稿或未按规范生成），可一键清理后重新归纳。`
                : `${malformedCount} malformed segment(s) detected from earlier runs.`}
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="st-dy-ghost-btn"
                disabled={resettingMalformed}
                onClick={() => void handleResetMalformed(false)}
              >
                {isZh ? '仅重置' : 'Reset'}
              </button>
              {aiReady && (
                <button
                  type="button"
                  className="st-dy-primary-btn"
                  disabled={resettingMalformed}
                  onClick={() => void handleResetMalformed(true)}
                >
                  <RotateCcw size={12} />
                  <span>{isZh ? '重置并重新归纳' : 'Reset & Re-run'}</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* 批处理实时进度与点阵思维波 */}
        {busy && batch && (
          <div className="st-dy-progress">
            <ThoughtMatrix
              active
              size="sm"
              liveVerb={
                batch.stage === 'merging'
                  ? isZh
                    ? '语义合并'
                    : 'Merging'
                  : isZh
                    ? `归纳 ${Math.min(batch.total, batch.done + batch.failed + 1)}/${batch.total}`
                    : `Summarizing ${Math.min(batch.total, batch.done + batch.failed + 1)}/${batch.total}`
              }
              statusText={
                batch.streamingText
                  ? batch.streamingText.replace(/\s+/g, ' ').slice(0, 72)
                  : batch.stage === 'merging'
                    ? isZh
                      ? '正在评估相邻活动段是否语义连贯…'
                      : 'Checking adjacent segments for semantic merge…'
                    : snapshot?.momentsModelLabel
                      ? `${snapshot.momentsModelLabel} · ${isZh ? '视觉归纳画面中…' : 'Visual summarization…'}`
                      : isZh
                        ? '正在逐段阅读屏幕画面…'
                        : 'Reading captured segments…'
              }
              seed={`dy-batch-${st.dayKey}-${batch.total}`}
            />
            <div className="st-dy-progress__track">
              <div className="st-dy-progress__fill" style={{ width: `${Math.max(4, progressPct)}%` }} />
            </div>
          </div>
        )}

        {/* 主体：Dayflow 自动时间线 Master-Detail 或 ScreenMemo 按小时倒序动态流 */}
        {viewMode === 'dayflow' ? (
          <DayflowTimelineView
            dayKey={st.dayKey}
            segments={segments}
            selectedSegmentId={selectedId}
            aiReady={aiReady}
            isZh={isZh}
            onOpenDrawer={(seg) => setSelectedId(seg.id)}
            onSummarizeSegment={handleRunSingle}
            onAskSegment={onAskSegment}
            onOpenLightbox={onOpenLightbox}
          />
        ) : isLoading && segments.length === 0 ? (
          <div className="st-card" style={{ padding: '22px 20px' }}>
            <ThoughtMatrix
              active
              size="sm"
              liveVerb={isZh ? '规划中' : 'Planning'}
              statusText={isZh ? '正在规划当日动态时段…' : 'Planning segments…'}
              seed={`dy-plan-${st.dayKey}`}
            />
          </div>
        ) : hourGroups.length === 0 ? (
          <div className="st-card st-empty">
            <Sparkles size={24} style={{ color: 'var(--st-dy-accent, var(--st-flow))' }} />
            <h3 className="st-empty__title">
              {segments.length > 0
                ? isZh
                  ? '当前筛选条件下暂无动态'
                  : 'No matching segments'
                : isZh
                  ? '这一天还没有形成动态时段'
                  : 'No activity segments recorded on this day'}
            </h3>
            <p className="st-empty__sub">
              {segments.length > 0
                ? isZh
                  ? '切换状态标签或清空顶部搜索词即可查看全部时段。'
                  : 'Clear filters or search query to see all segments.'
                : isZh
                  ? '系统会按 5 分钟窗口自动把屏幕活动与视觉截帧切分为动态段，配置 AI 后即可一键归纳为事件卡片。'
                  : 'Activity and screenshots are automatically sliced into 5-minute segments ready for AI summarization.'}
            </p>
          </div>
        ) : (
          <div className="st-dy-groups">
            {hourGroups.map((grp) => (
              <section
                key={grp.hour}
                className="st-dy-hgroup"
                onMouseEnter={() => setActiveHour(grp.hour)}
              >
                <header className="st-dy-hhead">
                  <strong className="st-dy-hhead__time cn-numeric">{grp.label}</strong>
                  <span className="st-dy-hhead__pill cn-numeric">
                    {isZh ? `${grp.segments.length} 段` : `${grp.segments.length} segs`}
                  </span>
                  {grp.totalFrames > 0 && (
                    <span className="st-dy-hhead__frames cn-numeric">
                      {framesLabel(grp.totalFrames, isZh)}
                    </span>
                  )}
                  {grp.apps.length > 0 && (
                    <span className="st-dy-hhead__icons">
                      {grp.apps.map((a) => {
                        const src = assetUrl(a.iconRelPath);
                        return (
                          <span
                            key={a.exeKey}
                            className="st-dy-app-ico"
                            title={a.displayName}
                            style={{
                              background: src ? 'transparent' : a.dominantColor || fallbackColorForName(a.displayName),
                            }}
                          >
                            {src ? <img src={src} alt="" decoding="async" /> : a.displayName.slice(0, 1).toUpperCase()}
                          </span>
                        );
                      })}
                    </span>
                  )}
                </header>

                <ul className="st-dy-list">
                  {grp.segments.map((seg) => {
                    const state = segStateOf(seg, batch);
                    const isOpen = !allCollapsed && !collapsedIds.has(seg.id);
                    const isRunningSeg = batch?.running && batch.activeSegmentId === seg.id;
                    return (
                      <SegmentCard
                        key={seg.id}
                        seg={seg}
                        state={state}
                        open={isOpen}
                        selected={selectedId === seg.id}
                        streamingText={isRunningSeg ? batch.streamingText : undefined}
                        aiReady={aiReady}
                        busy={busy}
                        isZh={isZh}
                        onSelect={handleSelect}
                        onToggleOpen={handleToggleOpen}
                        onSummarize={handleRunSingle}
                        onDelete={handleDeleteSeg}
                        onAskAi={handleAskAi}
                        onOpenFrame={handleOpenFrame}
                      />
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>

      {/* 右侧全高详情抽屉（Dayflow 与动态流统一使用当前视图数据源，B5 / P2-09） */}
      {drawerPresence.mounted && shownDrawer && (
        <DynamicsDrawer
          seg={shownDrawer.seg}
          index={shownDrawer.index}
          total={drawerPool.length}
          batch={batch}
          aiReady={aiReady}
          canForceMerge={canForceMergeSelected}
          isZh={isZh}
          presenceState={drawerPresence.state}
          onClose={() => setSelectedId(null)}
          onStep={(delta) => {
            const next = drawerPool[shownDrawer.index + delta];
            if (next) setSelectedId(next.id);
          }}
          onSummarize={handleRunSingle}
          onForceMerge={handleForceMerge}
          onDelete={handleDeleteSeg}
          onAskAi={handleAskAi}
          onOpenLightbox={onOpenLightbox}
        />
      )}
    </div>
  );
}
