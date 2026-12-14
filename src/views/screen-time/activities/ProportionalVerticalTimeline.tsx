// Chronoid 风格「时间比例垂直时间轴 × 并排日历列 × 左侧连续项目/分期色轨 × 50%–200% 缩放」：
// - 左侧 8px 连续分组项目/分期竖向色轨（合并同项目连续段）
// - 中栏按真实时间戳 top/height 比例排布的着色半透明活动卡片（应用图标 + 标题 + 时长 + 时间段 + 嵌套子窗口）
// - 右栏 1:1 时间刻度对齐的并排日历事件列（可开关，点击日程高亮重叠实际活动并计算匹配度）
// - 离线空白段点击直接带起止时间进入补录弹窗 + 底部选中会话速查条（短块也能秒改分期/项目或跳转应用详情）

import { useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpRight,
  Calendar,
  Pencil,
  Plus,
  StickyNote,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { notes, screenRecord } from '@/lib/ipc';
import { useRecedeBackdrop } from '@/lib/motion';
import { assetUrl } from '@/lib/platform';
import type { ScreenStage, SrCalendarEvent, SrSessionItem } from '@/lib/types';
import { Collapsible, Select } from '@/ui/controls';
import { notify } from '@/ui/overlays';

import { formatManualCategoryLabel } from '../aiOcrModel';
import {
  fallbackColorForName,
  formatClock,
  formatDuration,
  stageColorVar,
  stageSoftVar,
  todayDayKey,
} from '../format';
import { useScreenTime } from '../useScreenTimeState';

const ZOOM_STEPS = [50, 75, 100, 125, 150, 200] as const;
const BASE_PX_PER_HOUR = 112;
const STAGES: ScreenStage[] = ['flow', 'create', 'browse', 'distract'];
const SCHEDULE_COLORS = ['#007aff', '#34c759', '#5856d6', '#ff9500', '#ff3b30'] as const;

interface ScheduleDraft {
  id: string | null;
  title: string;
  startTime: string;
  endTime: string;
  color: string;
}

function resolveDayStartMs(dayKey: string, propStartMs: number): number {
  if (propStartMs > 0) return propStartMs;
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(y || 2026, (m || 1) - 1, d || 1, 0, 0, 0, 0).getTime();
}

function msToTimeInput(ms: number): string {
  const dt = new Date(ms);
  return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}

function timeInputToMs(baseDayStartMs: number, value: string): number {
  const [hRaw, mRaw] = value.split(':');
  const h = Math.max(0, Math.min(23, Number(hRaw) || 0));
  const m = Math.max(0, Math.min(59, Number(mRaw) || 0));
  const dt = new Date(baseDayStartMs);
  dt.setHours(h, m, 0, 0);
  return dt.getTime();
}

interface PackedBlock {
  id: string;
  primary: SrSessionItem;
  sessionIds: number[];
  startMs: number;
  endMs: number;
  durationMs: number;
  color: string;
  groupKey: string;
  subItems: { id: number; label: string; durationMs: number }[];
}

interface RailSpan {
  id: string;
  startMs: number;
  endMs: number;
  color: string;
  label: string;
}

interface GapSpan {
  id: string;
  startMs: number;
  endMs: number;
  durationMs: number;
}

function accentForSession(s: SrSessionItem): string {
  if (s.projectColor) return s.projectColor;
  return stageColorVar(s.stage);
}

export function ProportionalVerticalTimeline({
  dayKey,
  dayStartMs,
  sessions,
  calendarEvents,
  projects = [],
  highlightSessionIds = null,
  selectedSessionId,
  onSelectSession,
  onContextSession,
  onReclassify,
  onAssignProject,
  onSelectApp,
  onOpenManual,
  onOpenManualRange,
}: {
  dayKey: string;
  dayStartMs: number;
  sessions: SrSessionItem[];
  calendarEvents: SrCalendarEvent[];
  projects?: { id: string; name: string; color: string }[];
  highlightSessionIds?: Set<number> | null;
  selectedSessionId: number | null;
  onSelectSession: (s: SrSessionItem | null) => void;
  onContextSession: (e: React.MouseEvent, s: SrSessionItem) => void;
  onReclassify: (sessionId: number, stage: ScreenStage) => void;
  onAssignProject?: (sessionId: number, projectId: string | null) => void;
  onSelectApp?: (appId: number) => void;
  onOpenManual: () => void;
  onOpenManualRange?: (startMs: number, endMs: number) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const qc = useQueryClient();
  const st = useScreenTime();
  const [zoomPct, setZoomPct] = useState<number>(100);
  const [showCalendar, setShowCalendar] = useState<boolean>(true);
  const [selectedCalId, setSelectedCalId] = useState<string | null>(null);
  const [scheduleDraft, setScheduleDraft] = useState<ScheduleDraft | null>(null);
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const baseDayStartMs = useMemo(
    () => resolveDayStartMs(dayKey, dayStartMs),
    [dayKey, dayStartMs],
  );
  const pxPerHour = (BASE_PX_PER_HOUR * zoomPct) / 100;
  const pxPerMs = pxPerHour / 3_600_000;

  useRecedeBackdrop(scheduleDraft !== null);

  useEffect(() => {
    if (!scheduleDraft) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setScheduleDraft(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [scheduleDraft]);

  const openCreateSchedule = (startMs?: number, endMs?: number) => {
    const now = Date.now();
    const defaultStart =
      startMs ??
      (dayKey === todayDayKey()
        ? Math.floor(now / 1_800_000) * 1_800_000
        : baseDayStartMs + 10 * 3_600_000);
    const clampedStart = Math.max(baseDayStartMs, Math.min(baseDayStartMs + 23 * 3_600_000, defaultStart));
    const clampedEnd = Math.min(
      baseDayStartMs + 23 * 3_600_000 + 55 * 60_000,
      endMs ?? clampedStart + 3_600_000,
    );
    setScheduleDraft({
      id: null,
      title: '',
      startTime: msToTimeInput(clampedStart),
      endTime: msToTimeInput(Math.max(clampedStart + 15 * 60_000, clampedEnd)),
      color: SCHEDULE_COLORS[0],
    });
  };

  const openEditSchedule = (ev: SrCalendarEvent) => {
    setScheduleDraft({
      id: ev.id,
      title: ev.title,
      startTime: msToTimeInput(ev.startMs),
      endTime: msToTimeInput(ev.endMs),
      color: ev.color || SCHEDULE_COLORS[0],
    });
  };

  const handleSaveSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!scheduleDraft || scheduleBusy) return;
    const title = scheduleDraft.title.trim();
    if (!title) {
      notify.error(isZh ? '请输入日程标题' : 'Please enter a schedule title');
      return;
    }
    const startMs = timeInputToMs(baseDayStartMs, scheduleDraft.startTime);
    const endMs = timeInputToMs(baseDayStartMs, scheduleDraft.endTime);
    if (endMs <= startMs) {
      notify.error(isZh ? '结束时间必须晚于开始时间' : 'End time must be after start time');
      return;
    }
    setScheduleBusy(true);
    try {
      await screenRecord.upsertCalendarEvent({
        id: scheduleDraft.id,
        title,
        startMs,
        endMs,
        color: scheduleDraft.color,
        calendarName: isZh ? '我的计划' : 'Planned',
      });
      await qc.invalidateQueries({ queryKey: ['sr-day'] });
      notify.success(
        scheduleDraft.id
          ? isZh
            ? '已更新计划日程'
            : 'Schedule updated'
          : isZh
            ? '已添加计划日程'
            : 'Schedule added',
      );
      setScheduleDraft(null);
    } catch (err) {
      notify.error(err);
    } finally {
      setScheduleBusy(false);
    }
  };

  const handleDeleteSchedule = async (id: string) => {
    if (scheduleBusy) return;
    setScheduleBusy(true);
    try {
      await screenRecord.deleteCalendarEvent(id);
      await qc.invalidateQueries({ queryKey: ['sr-day'] });
      if (selectedCalId === id) setSelectedCalId(null);
      setScheduleDraft(null);
      notify.success(isZh ? '已删除计划日程' : 'Schedule deleted');
    } catch (err) {
      notify.error(err);
    } finally {
      setScheduleBusy(false);
    }
  };

  // 合并相邻同应用+同项目活动，保留子窗口作为嵌套行（对齐图 2 Chronoid 层级密度）
  const blocks = useMemo<PackedBlock[]>(() => {
    const active = sessions
      .filter((s) => s.stage !== 'away')
      .sort((a, b) => a.startMs - b.startMs);

    const out: PackedBlock[] = [];
    for (const s of active) {
      const groupKey = s.projectId ? `p:${s.projectId}` : `s:${s.stage}`;
      const color = accentForSession(s);
      const prev = out[out.length - 1];
      if (
        prev &&
        prev.primary.appId === s.appId &&
        prev.groupKey === groupKey &&
        s.startMs - prev.endMs <= 120_000
      ) {
        prev.endMs = Math.max(prev.endMs, s.endMs);
        prev.durationMs += s.durationMs;
        prev.sessionIds.push(s.id);
        const label = s.subwindowName || s.manualNote || s.appName;
        const primaryLabel = prev.primary.subwindowName || prev.primary.manualNote || prev.primary.appName;
        if (label && label !== primaryLabel) {
          const existing = prev.subItems.find((x) => x.label === label);
          if (existing) existing.durationMs += s.durationMs;
          else prev.subItems.push({ id: s.id, label, durationMs: s.durationMs });
        }
      } else {
        out.push({
          id: `blk-${s.id}`,
          primary: s,
          sessionIds: [s.id],
          startMs: s.startMs,
          endMs: s.endMs,
          durationMs: Math.max(1000, s.durationMs),
          color,
          groupKey,
          subItems: [],
        });
      }
    }
    return out;
  }, [sessions]);

  // 选中的日程事件与重叠实际活动匹配度计算（§5.3：点击日程高亮重叠实际活动并计算匹配度）
  const selectedCal = useMemo(
    () => (selectedCalId ? calendarEvents.find((e) => e.id === selectedCalId) ?? null : null),
    [calendarEvents, selectedCalId],
  );

  const calMatchInfo = useMemo(() => {
    if (!selectedCal) return null;
    const evDur = Math.max(1, selectedCal.endMs - selectedCal.startMs);
    let overlapMs = 0;
    const overlapIds = new Set<number>();
    for (const s of sessions) {
      if (s.stage === 'away') continue;
      const ov = Math.min(s.endMs, selectedCal.endMs) - Math.max(s.startMs, selectedCal.startMs);
      if (ov > 0) {
        overlapMs += ov;
        overlapIds.add(s.id);
      }
    }
    const pct = Math.min(100, Math.round((overlapMs / evDur) * 100));
    return { overlapMs, evDur, pct, overlapIds };
  }, [selectedCal, sessions]);

  const effectiveHighlightIds = useMemo(() => {
    if (calMatchInfo) return calMatchInfo.overlapIds;
    return highlightSessionIds;
  }, [calMatchInfo, highlightSessionIds]);

  // 左侧连续项目/分期色轨（相邻同组 gap <= 8min 融合成一条竖向长条）
  const rails = useMemo<RailSpan[]>(() => {
    const out: RailSpan[] = [];
    for (const b of blocks) {
      const prev = out[out.length - 1];
      const label = b.primary.projectName || t(`screenTime.stages.${b.primary.stage}`);
      if (prev && prev.color === b.color && prev.label === label && b.startMs - prev.endMs <= 8 * 60_000) {
        prev.endMs = Math.max(prev.endMs, b.endMs);
      } else {
        out.push({
          id: `rail-${b.id}`,
          startMs: b.startMs,
          endMs: b.endMs,
          color: b.color,
          label,
        });
      }
    }
    return out;
  }, [blocks, t]);

  // 离线空白段（>= 18 分钟，供用户直觉补录线下会议/午休）
  const gaps = useMemo<GapSpan[]>(() => {
    const out: GapSpan[] = [];
    for (let i = 1; i < blocks.length; i += 1) {
      const prev = blocks[i - 1]!;
      const cur = blocks[i]!;
      const d = cur.startMs - prev.endMs;
      if (d >= 18 * 60_000) {
        out.push({ id: `gap-${prev.id}-${cur.id}`, startMs: prev.endMs, endMs: cur.startMs, durationMs: d });
      }
    }
    return out;
  }, [blocks]);

  // 计算视图起止整点（贴合当日数据范围并留前后 1 小时呼吸区）
  const { startHour, endHour } = useMemo(() => {
    const allStarts: number[] = [];
    const allEnds: number[] = [];
    for (const b of blocks) {
      allStarts.push(b.startMs);
      allEnds.push(b.endMs);
    }
    if (showCalendar) {
      for (const ev of calendarEvents) {
        allStarts.push(ev.startMs);
        allEnds.push(ev.endMs);
      }
    }
    if (allStarts.length === 0) {
      return { startHour: 8, endHour: 20 };
    }
    const minMs = Math.min(...allStarts);
    const maxMs = Math.max(...allEnds);
    const sh = Math.max(0, Math.floor((minMs - baseDayStartMs) / 3_600_000));
    const eh = Math.min(24, Math.max(sh + 5, Math.ceil((maxMs - baseDayStartMs) / 3_600_000) + 1));
    return { startHour: sh, endHour: eh };
  }, [blocks, calendarEvents, baseDayStartMs, showCalendar]);

  const viewStartMs = baseDayStartMs + startHour * 3_600_000;
  const totalHours = Math.max(1, endHour - startHour);
  const canvasHeight = totalHours * pxPerHour;

  // 防止紧密短卡片发生文字压叠：记录视觉底边并向下顺延最小 2px
  const positionedBlocks = useMemo(() => {
    let lastBottom = -4;
    return blocks.map((b) => {
      const rawTop = Math.max(0, (b.startMs - viewStartMs) * pxPerMs);
      const rawH = Math.max(24, (b.endMs - b.startMs) * pxPerMs);
      const top = Math.max(rawTop, lastBottom + 2);
      const height = rawH;
      lastBottom = top + height;
      return { block: b, top, height };
    });
  }, [blocks, viewStartMs, pxPerMs]);

  const firstBlockStartMs = blocks[0]?.startMs ?? null;

  // 首次加载或切换日期时自动滚动至首个活动块附近
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || firstBlockStartMs == null) return;
    const firstTop = Math.max(0, (firstBlockStartMs - viewStartMs) * pxPerMs - 28);
    scroller.scrollTop = firstTop;
  }, [dayKey, firstBlockStartMs, viewStartMs, pxPerMs]);

  // 当联动筛选变化时，平滑滚至首个命中块
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !effectiveHighlightIds || effectiveHighlightIds.size === 0) return;
    const firstHit = positionedBlocks.find((pb) =>
      pb.block.sessionIds.some((id) => effectiveHighlightIds.has(id)),
    );
    if (!firstHit) return;
    scroller.scrollTo({ top: Math.max(0, firstHit.top - 48), behavior: 'smooth' });
  }, [effectiveHighlightIds, positionedBlocks]);

  const stepZoom = (dir: -1 | 1) => {
    setZoomPct((cur) => {
      const idx = ZOOM_STEPS.findIndex((z) => z >= cur);
      const safeIdx = idx < 0 ? 2 : idx;
      const nextIdx = Math.max(0, Math.min(ZOOM_STEPS.length - 1, safeIdx + dir));
      return ZOOM_STEPS[nextIdx]!;
    });
  };

  const handleWheelZoom = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    stepZoom(e.deltaY < 0 ? 1 : -1);
  };

  // 生成每 30 分钟网格线刻度
  const halfHourMarks = useMemo(() => {
    const marks: { hour: number; half: boolean; y: number; label: string }[] = [];
    for (let h = startHour; h <= endHour; h += 1) {
      const yFull = (h - startHour) * pxPerHour;
      marks.push({ hour: h, half: false, y: yFull, label: String(h) });
      if (h < endHour) {
        marks.push({
          hour: h,
          half: true,
          y: yFull + pxPerHour / 2,
          label: `${String(h).padStart(2, '0')}:30`,
        });
      }
    }
    return marks;
  }, [startHour, endHour, pxPerHour]);

  const effectiveCanvasHeight = Math.max(
    canvasHeight,
    positionedBlocks.length > 0
      ? positionedBlocks[positionedBlocks.length - 1]!.top +
          positionedBlocks[positionedBlocks.length - 1]!.height +
          36
      : canvasHeight,
  );

  // 当前选中会话（供底部速查条操作，短块也无压叠）
  const inspectedSession = useMemo(
    () => (selectedSessionId !== null ? sessions.find((s) => s.id === selectedSessionId) ?? null : null),
    [selectedSessionId, sessions],
  );

  // 今日实时时间红线
  const nowMs = Date.now();
  const showNowLine =
    dayKey === todayDayKey() &&
    nowMs >= viewStartMs &&
    nowMs <= baseDayStartMs + endHour * 3_600_000;
  const nowTop = showNowLine ? (nowMs - viewStartMs) * pxPerMs : 0;

  return (
    <div className="st-vtl">
      {/* 顶部 Chronoid 风格缩放与日历列控制条 */}
      <div className="st-vtl__bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
          <span className="st-vtl__summary cn-numeric">
            {blocks.length > 0
              ? isZh
                ? `${blocks.length} 段活动 · ${calendarEvents.length} 项日程`
                : `${blocks.length} blocks · ${calendarEvents.length} events`
              : isZh
                ? '暂无活动块'
                : 'No blocks'}
          </span>

          {selectedCal && calMatchInfo && (
            <span
              className="st-stage-chip cn-numeric"
              style={{ background: 'var(--st-good-soft)', color: 'var(--st-good)' }}
            >
              <Calendar size={11} />
              <span>
                {isZh
                  ? `日程匹配度 ${calMatchInfo.pct}% · ${formatDuration(calMatchInfo.overlapMs)}/${formatDuration(calMatchInfo.evDur)}`
                  : `Match ${calMatchInfo.pct}% · ${formatDuration(calMatchInfo.overlapMs)}/${formatDuration(calMatchInfo.evDur)}`}
              </span>
              <button
                type="button"
                aria-label={t('common.close')}
                onClick={() => setSelectedCalId(null)}
                style={{ display: 'inline-flex', color: 'inherit', marginLeft: 2 }}
              >
                <X size={11} />
              </button>
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className="st-pill-btn"
            style={{ height: 24, padding: '0 9px', fontSize: 11.5 }}
            onClick={() => openCreateSchedule()}
            data-tip={isZh ? '新建独立计划日程（便签定时提醒会自动同步至此列）' : 'Add planned schedule event (note reminders auto-sync)'}
          >
            <Plus size={11} />
            <span>{isZh ? '日程' : 'Event'}</span>
          </button>

          <button
            type="button"
            className={`st-pill-btn${showCalendar ? ' st-pill-btn--primary' : ''}`}
            style={{ height: 24, padding: '0 9px', fontSize: 11.5 }}
            onClick={() => {
              setShowCalendar((v) => !v);
              setSelectedCalId(null);
            }}
            data-tip={isZh ? '显示或隐藏并排日历列' : 'Toggle side-by-side calendar column'}
          >
            <Calendar size={11} />
            <span>{isZh ? '日历列' : 'Calendar'}</span>
          </button>

          <div className="st-vtl__zoom">
            <button
              type="button"
              className="st-icon-btn"
              style={{ width: 24, height: 24 }}
              disabled={zoomPct <= ZOOM_STEPS[0]}
              aria-label="Zoom out"
              onClick={() => stepZoom(-1)}
            >
              <ZoomOut size={13} />
            </button>
            <button
              type="button"
              className="st-vtl__zoom-pct cn-numeric"
              onClick={() => setZoomPct(100)}
              data-tip={isZh ? '重置 100% 缩放' : 'Reset zoom to 100%'}
            >
              {zoomPct}%
            </button>
            <button
              type="button"
              className="st-icon-btn"
              style={{ width: 24, height: 24 }}
              disabled={zoomPct >= (ZOOM_STEPS[ZOOM_STEPS.length - 1] ?? 200)}
              aria-label="Zoom in"
              onClick={() => stepZoom(1)}
            >
              <ZoomIn size={13} />
            </button>
          </div>
        </div>
      </div>

      {/* 3 轨（或隐藏日历后的 2 轨）时间比例垂直画布 */}
      <div
        ref={scrollRef}
        className="st-vtl__scroll"
        onWheel={handleWheelZoom}
      >
        {blocks.length === 0 && calendarEvents.length === 0 ? (
          <div className="st-empty" style={{ padding: '42px 16px' }}>
            <span className="st-empty__sub">{t('screenTime.phaseHint.activitiesSub')}</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button type="button" className="st-pill-btn" onClick={onOpenManual}>
                <Plus size={13} />
                <span>{t('screenTime.toolbar.addEntry')}</span>
              </button>
              <button type="button" className="st-pill-btn" onClick={() => openCreateSchedule()}>
                <Calendar size={13} />
                <span>{isZh ? '新建计划日程' : 'New Schedule'}</span>
              </button>
            </div>
          </div>
        ) : (
          <div
            className={`st-vtl__canvas${showCalendar ? '' : ' is-no-cal'}`}
            style={{ height: effectiveCanvasHeight }}
          >
            {/* 30 分钟横线与最右时间刻度列 */}
            {halfHourMarks.map((m) => (
              <div
                key={`${m.hour}-${m.half ? '30' : '00'}`}
                className={`st-vtl__gridline${m.half ? ' is-half' : ''}`}
                style={{ top: m.y }}
              >
                <span className="st-vtl__rule" />
                <span className="st-vtl__time cn-numeric">{m.label}</span>
              </div>
            ))}

            {/* 轨 1：左侧连续项目/分期色轨 */}
            <div className="st-vtl__rail-col" aria-hidden="true">
              {rails.map((r) => {
                const top = Math.max(0, (r.startMs - viewStartMs) * pxPerMs);
                const height = Math.max(14, (r.endMs - r.startMs) * pxPerMs - 2);
                return (
                  <div
                    key={r.id}
                    className="st-vtl__rail"
                    style={{ top, height, background: r.color }}
                    data-tip={r.label}
                  />
                );
              })}
            </div>

            {/* 轨 2：中栏比例活动卡片 + 离线空白段补录提示 */}
            <div className="st-vtl__blocks-col">
              {gaps.map((g) => {
                const top = Math.max(0, (g.startMs - viewStartMs) * pxPerMs) + 4;
                const height = Math.max(20, (g.endMs - g.startMs) * pxPerMs - 8);
                if (height < 28) return null;
                return (
                  <button
                    key={g.id}
                    type="button"
                    className="st-vtl__gap"
                    style={{ top, height }}
                    onClick={() =>
                      onOpenManualRange ? onOpenManualRange(g.startMs, g.endMs) : onOpenManual()
                    }
                  >
                    <Plus size={11} />
                    <span className="cn-numeric">
                      {isZh
                        ? `离开电脑 ${formatDuration(g.durationMs)} (${formatClock(g.startMs)}–${formatClock(g.endMs)}) · 点击补录`
                        : `Away ${formatDuration(g.durationMs)} (${formatClock(g.startMs)}–${formatClock(g.endMs)}) · Add entry`}
                    </span>
                  </button>
                );
              })}

              {positionedBlocks.map(({ block, top, height }) => {
                const s = block.primary;
                const isSelected = selectedSessionId === s.id;
                const isLit =
                  effectiveHighlightIds === null ||
                  block.sessionIds.some((id) => effectiveHighlightIds.has(id));
                const iconSrc = assetUrl(s.appIcon);
                const fallbackBg = s.appColor || fallbackColorForName(s.appName);
                const title = s.subwindowName || s.manualNote || s.appName;
                const showRange = height >= 42;
                const showSubs = height >= 64 && block.subItems.length > 0;
                return (
                  <div
                    key={block.id}
                    className={`st-vtl__block${isSelected ? ' is-selected' : ''}${
                      effectiveHighlightIds !== null && isLit ? ' is-lit' : ''
                    }${effectiveHighlightIds !== null && !isLit ? ' is-dimmed' : ''}`}
                    style={
                      {
                        top,
                        height,
                        '--vtl-accent': block.color,
                      } as React.CSSProperties
                    }
                    onClick={() => onSelectSession(isSelected ? null : s)}
                    onContextMenu={(e) => onContextSession(e, s)}
                  >
                    <div className="st-vtl__block-head">
                      <span
                        className="st-vtl__app-ico"
                        style={{ background: iconSrc ? 'transparent' : fallbackBg }}
                      >
                        {iconSrc ? (
                          <img src={iconSrc} alt="" decoding="async" />
                        ) : (
                          s.appName.slice(0, 1).toUpperCase()
                        )}
                      </span>
                      <span className="st-vtl__block-title st-sensitive cn-truncate">
                        {title}
                      </span>
                      <span className="st-vtl__block-dur cn-numeric">
                        {formatDuration(block.durationMs)}
                      </span>
                    </div>

                    {showRange && (
                      <div className="st-vtl__block-sub cn-numeric">
                        <span>
                          {formatClock(block.startMs)} – {formatClock(block.endMs)}
                          {s.projectName ? ` · ${s.projectName}` : ''}
                        </span>
                        {s.source === 'manual' && (
                          <span className="st-manual-src-pill is-xs">
                            {isZh ? '手动' : 'Manual'}
                          </span>
                        )}
                      </div>
                    )}

                    {showSubs && (
                      <div className="st-vtl__subs">
                        {block.subItems.slice(0, 2).map((sub) => (
                          <div key={sub.id} className="st-vtl__subrow">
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

            {/* 轨 3：右栏 1:1 时间刻度并排日历列（自动同步便签提醒 + 点击空白新建独立计划日程） */}
            {showCalendar && (
              <div
                className="st-vtl__cal-col"
                onClick={(e) => {
                  if (e.target !== e.currentTarget) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const offsetY = Math.max(0, e.clientY - rect.top);
                  const rawMs = viewStartMs + offsetY / pxPerMs;
                  const snappedStart = Math.floor(rawMs / 900_000) * 900_000;
                  openCreateSchedule(snappedStart, snappedStart + 1_800_000);
                }}
              >
                {calendarEvents.length === 0 && (
                  <button
                    type="button"
                    className="st-vtl__cal-hint"
                    onClick={(e) => {
                      e.stopPropagation();
                      openCreateSchedule();
                    }}
                  >
                    <Plus size={12} />
                    <span>
                      {isZh
                        ? '点击空白新建计划 · 便签定时提醒自动同步'
                        : 'Click to plan · Note reminders auto-sync'}
                    </span>
                  </button>
                )}
                {calendarEvents.map((ev) => {
                  const top = Math.max(0, (ev.startMs - viewStartMs) * pxPerMs);
                  const height = Math.max(26, (ev.endMs - ev.startMs) * pxPerMs);
                  const isNote = ev.source === 'note';
                  const evColor = ev.color || (isNote ? '#ff9500' : 'var(--st-good)');
                  const isCalSelected = selectedCalId === ev.id;
                  return (
                    <button
                      key={ev.id}
                      type="button"
                      className={`st-vtl__cal-card${isCalSelected ? ' is-selected' : ''}`}
                      style={
                        {
                          top,
                          height,
                          '--cal-accent': evColor,
                        } as React.CSSProperties
                      }
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectSession(null);
                        setSelectedCalId(isCalSelected ? null : ev.id);
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        if (isNote && ev.noteId) {
                          void notes.openEditor(ev.noteId).catch(notify.error);
                        } else if (!isNote) {
                          openEditSchedule(ev);
                        }
                      }}
                      data-tip={`${ev.title} (${formatClock(ev.startMs)}–${formatClock(ev.endMs)} · ${
                        isNote ? (isZh ? '来自便签提醒' : 'Note reminder') : isZh ? '独立计划' : 'Planned'
                      })`}
                    >
                      <div className="st-vtl__cal-head">
                        {isNote ? (
                          <StickyNote size={11} style={{ flex: 'none', color: evColor }} />
                        ) : (
                          <Calendar size={11} style={{ flex: 'none', color: evColor }} />
                        )}
                        <span className="cn-truncate">{ev.title}</span>
                        <span className="st-vtl__cal-badge">
                          {isNote ? (isZh ? '便签' : 'Note') : isZh ? '计划' : 'Plan'}
                        </span>
                      </div>
                      {height >= 42 && (
                        <span className="st-vtl__cal-time cn-numeric">
                          {formatClock(ev.startMs)} – {formatClock(ev.endMs)}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {/* 今日实时时间红线 */}
            {showNowLine && (
              <div className="st-vtl__now" style={{ top: nowTop }} aria-hidden="true">
                <i />
              </div>
            )}
          </div>
        )}
      </div>

      {/* 底部选中活动/日程速查与一键归类条（复用 Collapsible 平滑展开收缩） */}
      <Collapsible open={Boolean(inspectedSession || selectedCal)}>
        {inspectedSession && (
          <div className="st-vtl__inspector">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <span
                className="st-legend-dot"
                style={{ background: accentForSession(inspectedSession) }}
              />
              <strong className="st-sensitive cn-truncate" style={{ fontSize: 12.5 }}>
                {inspectedSession.subwindowName || inspectedSession.manualNote || inspectedSession.appName}
              </strong>
              <span className="cn-numeric" style={{ fontSize: 11.5, color: 'var(--st-ink-3)', whiteSpace: 'nowrap' }}>
                {formatClock(inspectedSession.startMs)}–{formatClock(inspectedSession.endMs)} ·{' '}
                {formatDuration(inspectedSession.durationMs)}
              </span>
              {inspectedSession.source === 'manual' && (
                <>
                  <span className="st-manual-src-pill is-xs">{isZh ? '手动' : 'Manual'}</span>
                  <span style={{ fontSize: 11, color: 'var(--st-ink-3)', whiteSpace: 'nowrap' }}>
                    {formatManualCategoryLabel(inspectedSession.manualTag, inspectedSession.stage, isZh)}
                  </span>
                </>
              )}
              {inspectedSession.source === 'manual' && (
                <div style={{ display: 'flex', gap: 4, marginLeft: 'auto' }}>
                  <button
                    type="button"
                    className="st-pill-btn"
                    style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                    onClick={() => st.openManualEdit(inspectedSession)}
                  >
                    <Pencil size={11} />
                    <span>{isZh ? '编辑' : 'Edit'}</span>
                  </button>
                  <button
                    type="button"
                    className="st-pill-btn"
                    style={{ height: 22, padding: '0 8px', fontSize: 11, color: 'var(--cn-danger, #ff3b30)' }}
                    onClick={async () => {
                      try {
                        await screenRecord.deleteManualSessions([inspectedSession.id]);
                        onSelectSession(null);
                        void qc.invalidateQueries({ queryKey: ['sr-day', dayKey] });
                        void qc.invalidateQueries({ queryKey: ['sr-sidebar', dayKey] });
                        notify.success(isZh ? '已删除该手动记录' : 'Manual entry deleted');
                      } catch (err) {
                        notify.error(err);
                      }
                    }}
                  >
                    <Trash2 size={11} />
                    <span>{isZh ? '删除' : 'Delete'}</span>
                  </button>
                </div>
              )}
              {inspectedSession.source !== 'manual' && inspectedSession.appId !== null && onSelectApp && (
                <button
                  type="button"
                  className="st-pill-btn"
                  style={{ height: 22, padding: '0 8px', fontSize: 11, marginLeft: 'auto' }}
                  onClick={() => onSelectApp(inspectedSession.appId!)}
                >
                  <span>{inspectedSession.appName}</span>
                  <ArrowUpRight size={11} />
                </button>
              )}
              <button
                type="button"
                className="st-icon-btn"
                style={{
                  width: 22,
                  height: 22,
                  marginLeft:
                    inspectedSession.source === 'manual' || (inspectedSession.appId !== null && onSelectApp)
                      ? 0
                      : 'auto',
                }}
                aria-label={t('common.close')}
                onClick={() => onSelectSession(null)}
              >
                <X size={12} />
              </button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {STAGES.map((sg) => {
                const active = inspectedSession.stage === sg;
                return (
                  <button
                    key={sg}
                    type="button"
                    className="st-stage-chip"
                    style={{
                      cursor: 'pointer',
                      background: active ? stageColorVar(sg) : stageSoftVar(sg),
                      color: active ? '#fff' : stageColorVar(sg),
                    }}
                    onClick={() => onReclassify(inspectedSession.id, sg)}
                  >
                    {t(`screenTime.stages.${sg}`)}
                  </button>
                );
              })}

              {onAssignProject && projects.length > 0 && (
                <Select
                  size="xs"
                  style={{ marginLeft: 'auto' }}
                  ariaLabel={isZh ? '归入项目' : 'Assign project'}
                  value={inspectedSession.projectId ?? ''}
                  onChange={(v) => onAssignProject(inspectedSession.id, v || null)}
                  options={[
                    { value: '', label: isZh ? '未归入项目' : 'No project' },
                    ...projects.map((p) => ({ value: p.id, label: p.name })),
                  ]}
                />
              )}
            </div>
          </div>
        )}
        {/* 选中日程速查条（支持跳转原便签或编辑/删除独立计划日程） */}
        {selectedCal && !inspectedSession && (
          <div className="st-vtl__inspector">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <span
                className="st-legend-dot"
                style={{
                  background: selectedCal.color || (selectedCal.source === 'note' ? '#ff9500' : 'var(--st-good)'),
                }}
              />
              <strong className="cn-truncate" style={{ fontSize: 12.5 }}>
                {selectedCal.title}
              </strong>
              <span
                className="st-stage-chip"
                style={{ background: 'var(--st-hover)', color: 'var(--st-ink-2)', fontSize: 10.5 }}
              >
                {selectedCal.source === 'note'
                  ? isZh
                    ? '便签同步'
                    : 'Note sync'
                  : isZh
                    ? '计划日程'
                    : 'Planned'}
              </span>
              <span className="cn-numeric" style={{ fontSize: 11.5, color: 'var(--st-ink-3)', whiteSpace: 'nowrap' }}>
                {formatClock(selectedCal.startMs)}–{formatClock(selectedCal.endMs)}
                {calMatchInfo ? ` · ${isZh ? '匹配' : 'Match'} ${calMatchInfo.pct}%` : ''}
              </span>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, marginLeft: 'auto' }}>
                {selectedCal.source === 'note' && selectedCal.noteId ? (
                  <button
                    type="button"
                    className="st-pill-btn st-pill-btn--primary"
                    style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                    onClick={() => void notes.openEditor(selectedCal.noteId!).catch(notify.error)}
                  >
                    <StickyNote size={11} />
                    <span>{isZh ? '打开原便签' : 'Open Note'}</span>
                    <ArrowUpRight size={11} />
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="st-pill-btn"
                      style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                      onClick={() => openEditSchedule(selectedCal)}
                    >
                      <Pencil size={11} />
                      <span>{isZh ? '编辑' : 'Edit'}</span>
                    </button>
                    <button
                      type="button"
                      className="st-pill-btn"
                      style={{ height: 22, padding: '0 8px', fontSize: 11, color: 'var(--st-distract)' }}
                      disabled={scheduleBusy}
                      onClick={() => void handleDeleteSchedule(selectedCal.id)}
                    >
                      <Trash2 size={11} />
                      <span>{t('common.delete')}</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="st-icon-btn"
                  style={{ width: 22, height: 22 }}
                  aria-label={t('common.close')}
                  onClick={() => setSelectedCalId(null)}
                >
                  <X size={12} />
                </button>
              </div>
            </div>
          </div>
        )}
      </Collapsible>

      {/* Portal 新建/编辑独立计划日程弹窗 */}
      {scheduleDraft &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="st-modal-backdrop" onClick={() => setScheduleDraft(null)}>
            <form
              className="st-modal"
              role="dialog"
              aria-modal="true"
              onClick={(e) => e.stopPropagation()}
              onSubmit={(e) => void handleSaveSchedule(e)}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <strong style={{ fontSize: 15, color: 'var(--st-ink)' }}>
                  {scheduleDraft.id
                    ? isZh
                      ? '编辑计划日程'
                      : 'Edit Schedule Event'
                    : isZh
                      ? '新建计划日程'
                      : 'New Schedule Event'}
                </strong>
                <button
                  type="button"
                  className="st-icon-btn"
                  aria-label={t('common.close')}
                  onClick={() => setScheduleDraft(null)}
                >
                  <X size={15} />
                </button>
              </div>

              <div className="st-field">
                <label htmlFor="st-sched-title">{isZh ? '日程标题' : 'Title'}</label>
                <input
                  id="st-sched-title"
                  className="st-input"
                  autoFocus
                  value={scheduleDraft.title}
                  onChange={(e) => setScheduleDraft((prev) => (prev ? { ...prev, title: e.target.value } : null))}
                  placeholder={isZh ? '例：需求评审 / 深度编码 90 分钟' : 'e.g. Design review / Deep work'}
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div className="st-field">
                  <label htmlFor="st-sched-start">{isZh ? '开始时间' : 'Start'}</label>
                  <input
                    id="st-sched-start"
                    type="time"
                    className="st-input cn-numeric"
                    value={scheduleDraft.startTime}
                    onChange={(e) =>
                      setScheduleDraft((prev) => (prev ? { ...prev, startTime: e.target.value } : null))
                    }
                  />
                </div>
                <div className="st-field">
                  <label htmlFor="st-sched-end">{isZh ? '结束时间' : 'End'}</label>
                  <input
                    id="st-sched-end"
                    type="time"
                    className="st-input cn-numeric"
                    value={scheduleDraft.endTime}
                    onChange={(e) => setScheduleDraft((prev) => (prev ? { ...prev, endTime: e.target.value } : null))}
                  />
                </div>
              </div>

              <div className="st-field">
                <label>{isZh ? '色彩标记' : 'Color'}</label>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  {SCHEDULE_COLORS.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      className={`st-color-dot${scheduleDraft.color === hex ? ' is-selected' : ''}`}
                      style={{ background: hex }}
                      aria-label={hex}
                      onClick={() => setScheduleDraft((prev) => (prev ? { ...prev, color: hex } : null))}
                    />
                  ))}
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 4 }}>
                <div>
                  {scheduleDraft.id && (
                    <button
                      type="button"
                      className="st-pill-btn"
                      style={{ color: 'var(--st-distract)' }}
                      disabled={scheduleBusy}
                      onClick={() => void handleDeleteSchedule(scheduleDraft.id!)}
                    >
                      <Trash2 size={13} />
                      <span>{t('common.delete')}</span>
                    </button>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <button type="button" className="st-pill-btn" onClick={() => setScheduleDraft(null)}>
                    <span>{t('common.cancel')}</span>
                  </button>
                  <button type="submit" className="st-pill-btn st-pill-btn--primary" disabled={scheduleBusy}>
                    <span>{t('common.save')}</span>
                  </button>
                </div>
              </div>
            </form>
          </div>,
          document.body,
        )}
    </div>
  );
}
