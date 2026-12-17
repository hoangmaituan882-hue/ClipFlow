// Dayflow 风格「自动时间线」Master-Detail 视图（UI 交互与排版参考 JerryZLiu/Dayflow, MIT）：
// - 顶部 5 枚彩色分类筛选胶囊（全部任务 / 核心专注 / 个人浏览 / 分心娱乐 / 空闲离开）
// - 左栏：竖向时刻轴线 + 锚点 + 按时长等比缩放的柔彩活动卡片（应用图标 + 标题 + 起止时间）
// - 右栏（约 38% 粘滞悬浮详情卡）：标题时间段 + 内嵌 16:9 画面与迷你延时播放 + 量化加粗 SUMMARY + 双橘色进度仪（FOCUS METER / DISTRACTIONS）

import { useQuery } from '@tanstack/react-query';
import {
  Coffee,
  Compass,
  Flame,
  Maximize2,
  MessageSquareText,
  Pause,
  Play,
  Sparkles,
  Trophy,
  Zap,
} from 'lucide-react';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { assetUrl, srThumbUrl } from '@/lib/platform';
import type {
  DynamicsSegmentRow,
  ScreenStage,
  SrAiSegmentRef,
  SrFrameItem,
  SrSessionItem,
} from '@/lib/types';

import { fallbackColorForName, formatClock, formatDuration, formatDurationLong } from '../format';
import { tokenizeBoldMetrics } from '../overview/dayflowLayout';
import { parseEventVM } from './dynamicsModel';

type DayflowCat = 'all' | 'core' | 'personal' | 'distract' | 'idle';

interface DayflowBlock {
  id: string;
  segment: DynamicsSegmentRow | null;
  category: Exclude<DayflowCat, 'all'>;
  title: string;
  appName: string;
  appIcon: string | null;
  appColor: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  focusPct: number;
  distractPct: number;
  summaryText: string;
  bullets: string[];
  frames: SrFrameItem[];
  isSummarized: boolean;
}

function stageToDayflowCat(stage: ScreenStage): Exclude<DayflowCat, 'all'> {
  if (stage === 'flow' || stage === 'create') return 'core';
  if (stage === 'distract') return 'distract';
  if (stage === 'away') return 'idle';
  return 'personal';
}

function computeBlockMetrics(
  startMs: number,
  endMs: number,
  sessions: readonly SrSessionItem[],
): {
  category: Exclude<DayflowCat, 'all'>;
  focusPct: number;
  distractPct: number;
  topDistractApp: string | null;
  topDistractMs: number;
  switches: number;
} {
  let active = 0;
  let focus = 0;
  let distract = 0;
  let browse = 0;
  let switches = 0;
  const distractByApp = new Map<string, number>();

  for (const s of sessions) {
    const ov = Math.min(s.endMs, endMs) - Math.max(s.startMs, startMs);
    if (ov <= 0 || s.stage === 'away') continue;
    switches += 1;
    active += ov;
    if (s.stage === 'flow' || s.stage === 'create') focus += ov;
    else if (s.stage === 'distract') {
      distract += ov;
      distractByApp.set(s.appName, (distractByApp.get(s.appName) ?? 0) + ov);
    } else {
      browse += ov;
    }
  }

  if (active <= 0) {
    return { category: 'personal', focusPct: 0, distractPct: 0, topDistractApp: null, topDistractMs: 0, switches: 0 };
  }
  const focusPct = Math.round((focus / active) * 100);
  const distractPct = Math.round((distract / active) * 100);
  let category: Exclude<DayflowCat, 'all'> = 'personal';
  if (distract >= focus && distract >= browse && distract > 0) category = 'distract';
  else if (focus >= browse && focus > 0) category = 'core';

  let topDistractApp: string | null = null;
  let topDistractMs = 0;
  for (const [name, ms] of distractByApp.entries()) {
    if (ms > topDistractMs) {
      topDistractMs = ms;
      topDistractApp = name;
    }
  }
  return { category, focusPct, distractPct, topDistractApp, topDistractMs, switches };
}

export function DayflowTimelineView({
  dayKey,
  segments,
  selectedSegmentId = null,
  aiReady,
  isZh,
  onOpenDrawer,
  onSummarizeSegment,
  onAskSegment,
  onOpenLightbox,
}: {
  dayKey: string;
  segments: DynamicsSegmentRow[];
  selectedSegmentId?: number | null;
  aiReady: boolean;
  isZh: boolean;
  onOpenDrawer?: (seg: DynamicsSegmentRow) => void;
  onSummarizeSegment: (seg: DynamicsSegmentRow) => void;
  onAskSegment?: (seg: SrAiSegmentRef) => void;
  onOpenLightbox?: (frames: SrFrameItem[], index: number) => void;
}) {
  const { i18n } = useTranslation();
  const [catFilter, setCatFilter] = useState<DayflowCat>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [frameIdx, setFrameIdx] = useState(0);
  const [playing, setPlaying] = useState(false);

  const { data: dayOv } = useQuery({
    queryKey: ['sr-day', dayKey],
    queryFn: () => screenRecord.dayOverview(dayKey),
  });

  // 合并动态段与会话数据，构建 Dayflow 时间线活动块（无截帧时自动降级为会话聚合块）
  const blocks = useMemo<DayflowBlock[]>(() => {
    const sessions = dayOv?.sessions ?? [];
    const out: DayflowBlock[] = [];

    if (segments.length > 0) {
      for (const seg of segments) {
        const vm = seg.status === 'completed' ? parseEventVM(seg) : null;
        const m = computeBlockMetrics(seg.startMs, seg.endMs, sessions);
        const primaryApp = seg.apps[0];
        const primaryTitle = seg.titles[0]?.title?.trim() || '';
        const title =
          vm?.title?.trim() ||
          primaryTitle ||
          (primaryApp ? primaryApp.displayName : `${formatClock(seg.startMs)}–${formatClock(seg.endMs)}`);
        const durMs = Math.max(60_000, seg.endMs - seg.startMs);
        const durStr = formatDurationLong(durMs, i18n.language);

        const autoSummary = isZh
          ? `此时段从 ${formatClock(seg.startMs)} 开始至 ${formatClock(seg.endMs)} 结束，共持续 ${durStr}。核心专注占比 ${m.focusPct}%${
              m.distractPct > 0
                ? `，分心占比 ${m.distractPct}%${
                    m.topDistractApp ? `（主要来自 ${m.topDistractApp} ${formatDuration(m.topDistractMs)}）` : ''
                  }`
                : ''
            }，期间记录 ${seg.frameCount} 帧画面。`
          : `Started at ${formatClock(seg.startMs)} and ended ${formatClock(seg.endMs)}, totaling ${durStr}. Core focus was ${m.focusPct}%${
              m.distractPct > 0 ? ` with ${m.distractPct}% distractions` : ''
            } across ${seg.frameCount} captured frames.`;

        const summaryText = vm && vm.narrative.length > 0 ? vm.narrative.join(' ') : autoSummary;
        const bullets =
          vm && vm.steps.length > 0
            ? vm.steps.slice(0, 4).map((stStep) => (stStep.detail ? `${stStep.label} · ${stStep.detail}` : stStep.label))
            : seg.titles.slice(0, 3).map((t) => t.title);

        out.push({
          id: `seg-${seg.id}`,
          segment: seg,
          category: m.category,
          title,
          appName: primaryApp?.displayName || 'ClipFlow',
          appIcon: primaryApp?.iconRelPath ?? null,
          appColor: fallbackColorForName(primaryApp?.displayName || title),
          startMs: seg.startMs,
          endMs: seg.endMs,
          durationMs: durMs,
          focusPct: m.focusPct,
          distractPct: m.distractPct,
          summaryText,
          bullets,
          frames: seg.samples,
          isSummarized: seg.status === 'completed' && vm !== null,
        });
      }

      // 将 ≥ 15 分钟的离线/空闲会话段作为「空闲离开」插入
      for (const s of sessions) {
        if (s.stage !== 'away' || s.durationMs < 15 * 60_000) continue;
        const durStr = formatDurationLong(s.durationMs, i18n.language);
        out.push({
          id: `idle-${s.id}`,
          segment: null,
          category: 'idle',
          title: isZh ? `离开电脑 · ${durStr}` : `Idle / Away · ${durStr}`,
          appName: isZh ? '离开电脑' : 'Idle',
          appIcon: null,
          appColor: '#9ca3af',
          startMs: s.startMs,
          endMs: s.endMs,
          durationMs: s.durationMs,
          focusPct: 0,
          distractPct: 0,
          summaryText: isZh
            ? `从 ${formatClock(s.startMs)} 至 ${formatClock(s.endMs)} 共离开电脑 ${durStr}（无键鼠活动，未计入前台专注时长）。`
            : `Away from keyboard from ${formatClock(s.startMs)} to ${formatClock(s.endMs)} (${durStr}).`,
          bullets: [],
          frames: [],
          isSummarized: false,
        });
      }
    } else if (sessions.length > 0) {
      // 未开启截帧时，自动将相邻同分类会话聚合为 Dayflow 活动块
      const sorted = [...sessions].sort((a, b) => a.startMs - b.startMs);
      const grouped: {
        cat: Exclude<DayflowCat, 'all'>;
        sessions: SrSessionItem[];
        startMs: number;
        endMs: number;
      }[] = [];

      for (const s of sorted) {
        const cat = stageToDayflowCat(s.stage);
        if (cat === 'idle' && s.durationMs < 10 * 60_000) continue;
        const prev = grouped[grouped.length - 1];
        if (prev && prev.cat === cat && s.startMs - prev.endMs <= 5 * 60_000) {
          prev.endMs = Math.max(prev.endMs, s.endMs);
          prev.sessions.push(s);
        } else {
          grouped.push({ cat, sessions: [s], startMs: s.startMs, endMs: s.endMs });
        }
      }

      for (const g of grouped) {
        const lead = [...g.sessions].sort((a, b) => b.durationMs - a.durationMs)[0]!;
        const durMs = Math.max(60_000, g.endMs - g.startMs);
        const m = computeBlockMetrics(g.startMs, g.endMs, g.sessions);
        const durStr = formatDurationLong(durMs, i18n.language);
        const title =
          g.cat === 'idle'
            ? isZh
              ? `离开电脑 · ${durStr}`
              : `Idle · ${durStr}`
            : lead.subwindowName || lead.manualNote || lead.appName;
        out.push({
          id: `grp-${lead.id}`,
          segment: null,
          category: g.cat,
          title,
          appName: g.cat === 'idle' ? (isZh ? '离开电脑' : 'Idle') : lead.appName,
          appIcon: lead.appIcon,
          appColor: lead.appColor || fallbackColorForName(lead.appName),
          startMs: g.startMs,
          endMs: g.endMs,
          durationMs: durMs,
          focusPct: m.focusPct,
          distractPct: m.distractPct,
          summaryText:
            g.cat === 'idle'
              ? isZh
                ? `从 ${formatClock(g.startMs)} 至 ${formatClock(g.endMs)} 休息/离开 ${durStr}。`
                : `Idle from ${formatClock(g.startMs)} to ${formatClock(g.endMs)} (${durStr}).`
              : isZh
                ? `从 ${formatClock(g.startMs)} 开始至 ${formatClock(g.endMs)} 结束，在 ${lead.appName} 持续 ${durStr}，专注占比 ${m.focusPct}%，期间切换 ${m.switches} 次窗口。`
                : `Started at ${formatClock(g.startMs)} to ${formatClock(g.endMs)} in ${lead.appName} (${durStr}), with ${m.focusPct}% focus across ${m.switches} slices.`,
          bullets: Array.from(
            new Set(g.sessions.map((x) => x.subwindowName || x.appName).filter(Boolean)),
          ).slice(0, 4),
          frames: [],
          isSummarized: false,
        });
      }
    }

    return out.sort((a, b) => a.startMs - b.startMs);
  }, [dayOv?.sessions, i18n.language, isZh, segments]);

  const counts = useMemo(() => {
    const c = { all: blocks.length, core: 0, personal: 0, distract: 0, idle: 0 };
    for (const b of blocks) c[b.category] += 1;
    return c;
  }, [blocks]);

  const filtered = useMemo(
    () => (catFilter === 'all' ? blocks : blocks.filter((b) => b.category === catFilter)),
    [blocks, catFilter],
  );

  // 自动选中当前筛选结果中最新一条（或保持用户选中）
  const activeBlock = useMemo(() => {
    if (selectedId) {
      const hit = filtered.find((b) => b.id === selectedId);
      if (hit) return hit;
    }
    return filtered[filtered.length - 1] ?? null;
  }, [filtered, selectedId]);

  // 响应顶部 24h 分段活动条的跨视图联动定位（P2-09）
  useEffect(() => {
    if (selectedSegmentId == null) return;
    setCatFilter('all');
    setSelectedId(`seg-${selectedSegmentId}`);
  }, [selectedSegmentId]);

  useEffect(() => {
    setFrameIdx(0);
    setPlaying(false);
  }, [activeBlock?.id]);

  // 迷你内嵌延时播放（尊重 prefers-reduced-motion）
  useEffect(() => {
    if (!playing || !activeBlock || activeBlock.frames.length <= 1) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setPlaying(false);
      return;
    }
    const timer = window.setInterval(() => {
      setFrameIdx((cur) => (cur + 1) % activeBlock.frames.length);
    }, 900);
    return () => window.clearInterval(timer);
  }, [activeBlock, playing]);

  const pills: { id: DayflowCat; label: string; icon: typeof Trophy }[] = [
    { id: 'all', label: isZh ? '全部任务' : 'All tasks', icon: Trophy },
    { id: 'core', label: isZh ? '核心专注' : 'Core tasks', icon: Zap },
    { id: 'personal', label: isZh ? '个人浏览' : 'Personal tasks', icon: Compass },
    { id: 'distract', label: isZh ? '分心娱乐' : 'Distractions', icon: Flame },
    { id: 'idle', label: isZh ? '空闲离开' : 'Idle time', icon: Coffee },
  ];

  const activeFrame = activeBlock?.frames[frameIdx] ?? activeBlock?.frames[0] ?? null;
  const activeIconSrc = assetUrl(activeBlock?.appIcon);
  const summarySpans = useMemo(
    () => tokenizeBoldMetrics(activeBlock?.summaryText ?? ''),
    [activeBlock?.summaryText],
  );

  return (
    <div className="st-df-stage">
      {/* 左主区：Dayflow 顶部 5 分类胶囊 + 竖向时间轴比例柔彩卡片 */}
      <div className="st-df-left">
        <div className="st-df-pills" role="tablist" aria-label={isZh ? '按类别筛选时间线' : 'Filter timeline'}>
          {pills.map((p) => {
            const Icon = p.icon;
            const active = catFilter === p.id;
            return (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`st-df-pill is-${p.id}${active ? ' is-active' : ''}`}
                onClick={() => setCatFilter(p.id)}
              >
                <Icon size={12} />
                <span>{p.label}</span>
                {counts[p.id] > 0 && <em className="cn-numeric">{counts[p.id]}</em>}
              </button>
            );
          })}
        </div>

        {filtered.length === 0 ? (
          <div className="st-empty" style={{ padding: '48px 16px' }}>
            <span className="st-empty__sub">
              {isZh ? '当前分类下暂无时间线活动块' : 'No timeline blocks in this category'}
            </span>
          </div>
        ) : (
          <div className="st-df-timeline">
            {filtered.map((blk) => {
              const isSelected = activeBlock?.id === blk.id;
              const iconSrc = assetUrl(blk.appIcon);
              const mins = Math.max(1, Math.round(blk.durationMs / 60_000));
              const cardH = Math.max(52, Math.min(138, Math.round(34 + mins * 1.45)));
              return (
                <div
                  key={blk.id}
                  id={blk.segment ? `dy-row-${blk.segment.id}` : undefined}
                  className="st-df-row"
                >
                  <div className="st-df-axis">
                    <span className="st-df-axis__time cn-numeric">{formatClock(blk.startMs)}</span>
                    <span className={`st-df-axis__dot is-${blk.category}`} aria-hidden="true" />
                    <span className="st-df-axis__line" aria-hidden="true" />
                  </div>

                  <button
                    type="button"
                    className={`st-df-card is-${blk.category}${isSelected ? ' is-selected' : ''}`}
                    style={{ minHeight: cardH }}
                    onClick={() => setSelectedId(blk.id)}
                  >
                    <div className="st-df-card__head">
                      <span
                        className="st-df-card__ico"
                        style={{ background: iconSrc ? 'transparent' : blk.appColor }}
                      >
                        {iconSrc ? (
                          <img src={iconSrc} alt="" decoding="async" />
                        ) : (
                          blk.appName.slice(0, 1).toUpperCase()
                        )}
                      </span>
                      <span className="st-df-card__title st-sensitive cn-truncate">{blk.title}</span>
                      <span className="st-df-card__dur cn-numeric">{formatDuration(blk.durationMs)}</span>
                    </div>
                    <div className="st-df-card__sub cn-numeric">
                      <span>
                        {formatClock(blk.startMs)} – {formatClock(blk.endMs)}
                      </span>
                      {blk.isSummarized && (
                        <span className="st-df-card__ai-dot">
                          <Sparkles size={10} />
                          <span>AI</span>
                        </span>
                      )}
                    </div>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 右粘滞悬浮详情检查卡（38%）：16:9 画面 + 量化加粗 SUMMARY + 双进度仪 */}
      <aside className="st-df-inspector">
        {!activeBlock ? (
          <div className="st-empty" style={{ padding: '48px 16px' }}>
            <span className="st-empty__sub">
              {isZh ? '选择左侧时段查看详情' : 'Select a block to view details'}
            </span>
          </div>
        ) : (
          <>
            <div className="st-df-insp__head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                <span
                  className="st-df-card__ico"
                  style={{ width: 24, height: 24, background: activeIconSrc ? 'transparent' : activeBlock.appColor }}
                >
                  {activeIconSrc ? (
                    <img src={activeIconSrc} alt="" decoding="async" />
                  ) : (
                    activeBlock.appName.slice(0, 1).toUpperCase()
                  )}
                </span>
                <div style={{ minWidth: 0 }}>
                  <h3 className="st-df-insp__title st-sensitive cn-truncate">{activeBlock.title}</h3>
                  <div className="st-df-insp__time cn-numeric">
                    {formatClock(activeBlock.startMs)} – {formatClock(activeBlock.endMs)} ·{' '}
                    {formatDurationLong(activeBlock.durationMs, i18n.language)}
                  </div>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                {activeBlock.segment && onOpenDrawer && (
                  <button
                    type="button"
                    className="st-pill-btn"
                    style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                    onClick={() => onOpenDrawer(activeBlock.segment!)}
                  >
                    <span>{isZh ? '抽屉详情' : 'Drawer'}</span>
                  </button>
                )}
                {activeBlock.segment && !activeBlock.isSummarized && aiReady && (
                  <button
                    type="button"
                    className="st-pill-btn"
                    style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                    onClick={() => onSummarizeSegment(activeBlock.segment!)}
                  >
                    <Sparkles size={11} />
                    <span>{isZh ? '归纳' : 'Summarize'}</span>
                  </button>
                )}
                {activeBlock.segment && onAskSegment && (
                  <button
                    type="button"
                    className="st-pill-btn"
                    style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                    onClick={() =>
                      onAskSegment({
                        id: activeBlock.segment!.id,
                        dayKey: activeBlock.segment!.dayKey,
                        startMs: activeBlock.startMs,
                        endMs: activeBlock.endMs,
                        title: activeBlock.title,
                      })
                    }
                  >
                    <MessageSquareText size={11} />
                    <span>{isZh ? '问 AI' : 'Ask'}</span>
                  </button>
                )}
              </div>
            </div>

            {/* 内嵌 16:9 画面预览 + 迷你延时播放 */}
            {activeFrame ? (
              <div className="st-df-insp__media">
                <img
                  src={srThumbUrl(activeFrame.id, activeFrame.fileRev, activeFrame.relPath)}
                  alt=""
                  className="st-sensitive"
                  onClick={() => onOpenLightbox?.(activeBlock.frames, frameIdx)}
                />
                <div className="st-df-insp__media-bar">
                  {activeBlock.frames.length > 1 && (
                    <button
                      type="button"
                      className="st-df-media-btn"
                      onClick={() => setPlaying((v) => !v)}
                      title={playing ? (isZh ? '暂停回放' : 'Pause') : isZh ? '迷你延时播放' : 'Play timelapse'}
                    >
                      {playing ? <Pause size={11} /> : <Play size={11} />}
                      <span className="cn-numeric">
                        {frameIdx + 1}/{activeBlock.frames.length}
                      </span>
                    </button>
                  )}
                  <span className="st-df-media-ts cn-numeric">{formatClock(activeFrame.tsMs)}</span>
                  {onOpenLightbox && (
                    <button
                      type="button"
                      className="st-df-media-btn"
                      style={{ marginLeft: 'auto' }}
                      onClick={() => onOpenLightbox(activeBlock.frames, frameIdx)}
                      title={isZh ? '查看大图' : 'View full image'}
                    >
                      <Maximize2 size={11} />
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="st-df-insp__media is-empty">
                <span className="st-df-insp__empty-app">{activeBlock.appName}</span>
                <span>{isZh ? '该时段没有截屏画面' : 'No screenshots in this block'}</span>
              </div>
            )}

            {/* Dayflow SUMMARY 叙事复盘（时间、时长、百分比自动加粗） */}
            <div className="st-df-insp__summary">
              <div className="st-df-insp__label">{isZh ? '摘要' : 'SUMMARY'}</div>
              <p className="st-df-insp__prose st-sensitive">
                {summarySpans.map((sp, i) =>
                  sp.bold ? <strong key={i}>{sp.text}</strong> : <Fragment key={i}>{sp.text}</Fragment>,
                )}
              </p>
              {activeBlock.bullets.length > 0 && (
                <ul className="st-df-insp__bullets">
                  {activeBlock.bullets.map((b, i) => (
                    <li key={i} className="st-sensitive cn-truncate">
                      {b}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* Dayflow 底部双橘色进度仪：FOCUS METER × DISTRACTIONS */}
            <div className="st-df-meters">
              <div className="st-df-meter">
                <span className="st-df-meter__lbl">{isZh ? 'FOCUS METER · 专注' : 'FOCUS METER'}</span>
                <strong className="st-df-meter__val cn-numeric">{activeBlock.focusPct}%</strong>
                <div className="st-df-meter__track">
                  <span style={{ width: `${Math.min(100, activeBlock.focusPct)}%` }} />
                </div>
              </div>
              <div className="st-df-meter is-distract">
                <span className="st-df-meter__lbl">{isZh ? 'DISTRACTIONS · 分心' : 'DISTRACTIONS'}</span>
                <strong className="st-df-meter__val cn-numeric">{activeBlock.distractPct}%</strong>
                <div className="st-df-meter__track">
                  <span style={{ width: `${Math.min(100, activeBlock.distractPct)}%` }} />
                </div>
              </div>
            </div>
          </>
        )}
      </aside>
    </div>
  );
}
