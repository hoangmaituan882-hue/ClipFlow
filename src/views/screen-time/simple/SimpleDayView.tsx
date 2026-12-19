// 1:1 复刻 Screencap DayView.swift：
// 顶部大标题 + 吸顶彩色 DayStrip（0ms 悬停 Scrubbing 预览 + 滚动联动高亮） + Thread 区块（4px 分布微条 + 3 列截图）。

import { Check, Loader2, PauseCircle, Sparkles } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import type { SimpleDayPayload, SimpleMoment } from '@/lib/types';

import {
  clockFraction,
  displayPreviewTitle,
  formatClockHM,
  formatDayChip,
  formatFullDayHeading,
  formatSimpleDuration,
  hourMarksInSpan,
  markColor,
  pickNearestFrame,
  preloadThumbFrames,
  SimpleShot,
  ThreadMark,
} from './simpleTheme';

export function SimpleDayView({
  data,
  isDark,
  isZh,
  selectedMomentId,
  scrolled,
  polishingHeadline,
  headlineFeedback,
  trackingEnabled = true,
  capturePaused = false,
  onTogglePause,
  onSelectMoment,
  onOpenThread,
  onSelectDay,
  onPolishHeadline,
}: {
  data: SimpleDayPayload;
  isDark: boolean;
  isZh: boolean;
  selectedMomentId: number | null;
  scrolled: boolean;
  polishingHeadline?: boolean;
  headlineFeedback?: { kind: 'success' | 'error'; text: string } | null;
  trackingEnabled?: boolean;
  capturePaused?: boolean;
  onTogglePause?: () => void;
  onSelectMoment: (moment: SimpleMoment, frameId?: number | null) => void;
  onOpenThread: (threadKey: string) => void;
  onSelectDay: (dayKey: string) => void;
  onPolishHeadline?: () => void;
}) {
  const [hoveredThreadKey, setHoveredThreadKey] = useState<string | null>(null);
  const [pointedRange, setPointedRange] = useState<[number, number] | null>(null);
  const [visibleThreads, setVisibleThreads] = useState<Set<string>>(() => new Set());
  const [scrubX, setScrubX] = useState<number | null>(null);
  const [stripWidth, setStripWidth] = useState<number>(600);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const sectionRefs = useRef<Map<string, HTMLElement>>(new Map());

  // 切日、失焦或滚动时自动清理悬停浮卡与高亮，避免残留遮挡
  useEffect(() => {
    setHoveredThreadKey(null);
    setPointedRange(null);
    setScrubX(null);
    setVisibleThreads(new Set());
  }, [data.dayKey]);

  useEffect(() => {
    const clear = () => {
      setHoveredThreadKey(null);
      setPointedRange(null);
      setScrubX(null);
    };
    const scrollHost = stripRef.current?.closest('.sc-main');
    window.addEventListener('blur', clear);
    scrollHost?.addEventListener('scroll', clear, { passive: true });
    return () => {
      window.removeEventListener('blur', clear);
      scrollHost?.removeEventListener('scroll', clear);
    };
  }, []);

  // 滚动联动吸顶条高亮当前视口顶部的 Thread（threshold: 0 + 顶部视带，确保超长主力主题也能稳定命中）
  useEffect(() => {
    const scrollRoot = stripRef.current?.closest('.sc-main') ?? null;
    const observer = new IntersectionObserver(
      (entries) => {
        setVisibleThreads((prev) => {
          const next = new Set(prev);
          for (const entry of entries) {
            const key = (entry.target as HTMLElement).dataset.threadKey;
            if (!key) continue;
            if (entry.isIntersecting) next.add(key);
            else next.delete(key);
          }
          return next;
        });
      },
      { root: scrollRoot, threshold: 0, rootMargin: '-110px 0px -68% 0px' },
    );
    for (const el of sectionRefs.current.values()) {
      observer.observe(el);
    }
    return () => observer.disconnect();
  }, [data.dayKey, data.threads]);

  const focusedThreadKey = useMemo(() => {
    if (hoveredThreadKey) return hoveredThreadKey;
    if (!scrolled) return null;
    return data.threads.find((t) => visibleThreads.has(t.key))?.key ?? null;
  }, [data.threads, hoveredThreadKey, scrolled, visibleThreads]);

  const hourMarks = useMemo(
    () => hourMarksInSpan(data.spanStartMs, data.spanEndMs),
    [data.spanEndMs, data.spanStartMs],
  );

  const scrubAtMs = useMemo(() => {
    if (scrubX === null || data.spanEndMs <= data.spanStartMs) return null;
    const frac = Math.max(0, Math.min(1, scrubX / Math.max(1, stripWidth)));
    return Math.round(data.spanStartMs + frac * (data.spanEndMs - data.spanStartMs));
  }, [data.spanEndMs, data.spanStartMs, scrubX, stripWidth]);

  const momentById = useMemo(() => {
    const map = new Map<number, SimpleMoment>();
    for (const m of data.allMoments) map.set(m.id, m);
    return map;
  }, [data.allMoments]);

  const scrubMoment = useMemo(() => {
    if (scrubAtMs === null || data.allMoments.length === 0) return null;
    // 优先命中不重叠的真实时间轴片段（即便前后动态跨短途切屏合并，也能精确回显指针当下实际在看的应用/主题）
    const exactSeg = data.strip.find((seg) => scrubAtMs >= seg.startMs && scrubAtMs <= seg.endMs);
    if (exactSeg) {
      const m = momentById.get(exactSeg.momentId);
      if (m) return m;
    }
    const exact = data.allMoments.find((m) => scrubAtMs >= m.startMs && scrubAtMs <= m.endMs);
    if (exact) return exact;
    // 找距离指针最近的片段 / 时刻
    if (data.strip.length > 0) {
      let bestSeg = data.strip[0]!;
      let bestDist = Infinity;
      for (const seg of data.strip) {
        const mid = (seg.startMs + seg.endMs) / 2;
        const d = Math.abs(mid - scrubAtMs);
        if (d < bestDist) {
          bestDist = d;
          bestSeg = seg;
        }
      }
      const m = momentById.get(bestSeg.momentId);
      if (m) return m;
    }
    let best = data.allMoments[0]!;
    let bestDist = Infinity;
    for (const m of data.allMoments) {
      const mid = (m.startMs + m.endMs) / 2;
      const d = Math.abs(mid - scrubAtMs);
      if (d < bestDist) {
        bestDist = d;
        best = m;
      }
    }
    return best;
  }, [data.allMoments, data.strip, momentById, scrubAtMs]);

  const scrubFrame = useMemo(() => {
    if (!scrubMoment || scrubAtMs === null) return null;
    const list = data.momentFrames?.[String(scrubMoment.id)];
    if (list && list.length > 0) {
      return pickNearestFrame(list, scrubAtMs)?.frame ?? scrubMoment.cover;
    }
    return scrubMoment.cover;
  }, [data.momentFrames, scrubAtMs, scrubMoment]);

  useEffect(() => {
    if (!scrubMoment) return;
    const list = data.momentFrames?.[String(scrubMoment.id)];
    if (list && list.length > 1) preloadThumbFrames(list);
  }, [data.momentFrames, scrubMoment]);

  const latestActiveDay = useMemo(() => {
    const candidates = data.activeDaysInMonth.filter((dk) => dk !== data.dayKey);
    return candidates.length > 0 ? candidates[candidates.length - 1]! : null;
  }, [data.activeDaysInMonth, data.dayKey]);

  return (
    <div className="sc-day">
      <div className="sc-day__header">
        <div className="sc-day__meta">
          <span className="sc-day__date">{formatFullDayHeading(data.dayKey, isZh)}</span>
          {data.activeMs > 0 && (
            <span className="sc-day__total sc-mono">{formatSimpleDuration(data.activeMs)}</span>
          )}
        </div>
        <div className="sc-day__headline-row">
          <h1 className="sc-day__headline">{data.headline}</h1>
          {data.threads.length > 0 && onPolishHeadline && (
            <button
              type="button"
              className="sc-day__headline-ai"
              data-busy={polishingHeadline ? 'true' : 'false'}
              data-done={headlineFeedback?.kind === 'success' ? 'true' : 'false'}
              disabled={polishingHeadline}
              title={isZh ? '用 AI 润色今日一句话大标题' : 'Polish headline with AI'}
              onClick={onPolishHeadline}
            >
              {polishingHeadline ? (
                <>
                  <Loader2 size={12} strokeWidth={2.1} className="sc-spin" />
                  <span>{isZh ? '润色中…' : 'Polishing…'}</span>
                </>
              ) : headlineFeedback?.kind === 'success' ? (
                <>
                  <Check size={12} strokeWidth={2.2} />
                  <span>{headlineFeedback.text}</span>
                </>
              ) : (
                <Sparkles size={12} strokeWidth={1.9} />
              )}
            </button>
          )}
        </div>
        {headlineFeedback?.kind === 'error' && (
          <div className="sc-day__headline-err">{headlineFeedback.text}</div>
        )}
      </div>

      {(!trackingEnabled || capturePaused) && (
        <div className="sc-paused-bar">
          <PauseCircle size={14} strokeWidth={1.8} style={{ color: 'var(--sc-ink4)', flexShrink: 0 }} />
          <span className="sc-paused-bar__text">
            {!trackingEnabled
              ? isZh
                ? '屏幕时间尚未开启，当前不会自动记录新活动'
                : 'Screen Time is off. New activity is not being recorded.'
              : isZh
                ? '屏幕记录已暂停，恢复后将继续采集画面'
                : 'Screen capture is paused.'}
          </span>
          {onTogglePause && (
            <button
              type="button"
              className="sc-outline-pill"
              onClick={onTogglePause}
            >
              {!trackingEnabled
                ? isZh
                  ? '前往开启…'
                  : 'Turn on…'
                : isZh
                  ? '恢复录制'
                  : 'Resume'}
            </button>
          )}
        </div>
      )}

      {data.threads.length === 0 ? (
        <div style={{ marginTop: 18 }}>
          <p style={{ fontSize: 13.5, color: 'var(--sc-ink6)', margin: '0 0 14px' }}>
            {data.recentFrames.length === 0
              ? isZh
                ? '这一天暂无屏幕记录。开启屏幕时间后，几分钟内会出现第一条活动。'
                : 'Nothing captured yet on this day.'
              : isZh
                ? '正在整理今日活动，先看看最新记录的画面：'
                : 'Latest captured screens from today:'}
          </p>
          {data.recentFrames.length === 0 && latestActiveDay && (
            <button
              type="button"
              className="sc-pill"
              style={{ marginBottom: 16 }}
              onClick={() => onSelectDay(latestActiveDay)}
            >
              {isZh
                ? `查看最近有记录的一天（${formatDayChip(latestActiveDay, true)}）`
                : `Jump to latest active day (${formatDayChip(latestActiveDay, false)})`}
            </button>
          )}
          {data.recentFrames.length > 0 && (
            <div className="sc-moments-grid">
              {data.recentFrames.map((f) => (
                <div key={f.id}>
                  <SimpleShot frame={f} thumbWidth={760} />
                  <div className="sc-moment-card__meta">
                    <span className="sc-moment-card__time sc-mono">{formatClockHM(f.tsMs)}</span>
                    <span className="sc-moment-card__title">
                      {displayPreviewTitle(f.subwindowName, f.appName, f.appName)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* 吸顶 DayStrip（与 Screencap DayView.swift:DayStrip 1:1 对齐） */}
          <div className="sc-strip-sticky" data-scrolled={scrolled ? 'true' : 'false'}>
            <div className="sc-strip__hours">
              {hourMarks.map((hm) => {
                const pct = clockFraction(hm, data.spanStartMs, data.spanEndMs) * 100;
                const clamped = Math.max(3, Math.min(97, pct));
                return (
                  <span
                    key={hm}
                    className="sc-strip__hour sc-mono"
                    style={{ left: `${clamped}%` }}
                  >
                    {formatClockHM(hm)}
                  </span>
                );
              })}
            </div>

            <div
              ref={stripRef}
              className="sc-strip__track-wrap"
              onMouseMove={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                setStripWidth(rect.width);
                setScrubX(Math.max(0, Math.min(rect.width, e.clientX - rect.left)));
              }}
              onMouseLeave={() => setScrubX(null)}
              onClick={() => {
                if (scrubMoment) onSelectMoment(scrubMoment, scrubFrame?.id ?? null);
              }}
            >
              <div className="sc-strip__track">
                {data.strip.map((seg, idx) => {
                  const left = clockFraction(seg.startMs, data.spanStartMs, data.spanEndMs) * 100;
                  const right = clockFraction(seg.endMs, data.spanStartMs, data.spanEndMs) * 100;
                  const width = Math.max(0.3, right - left);
                  const bg = seg.isTopThread
                    ? markColor(seg.colorIndex, isDark)
                    : 'rgba(130, 130, 125, 0.42)';
                  const dimmed = focusedThreadKey !== null && seg.threadKey !== focusedThreadKey;
                  return (
                    <span
                      key={`${seg.momentId}-${idx}`}
                      className="sc-strip__seg"
                      style={{
                        left: `${left}%`,
                        width: `${width}%`,
                        background: bg,
                        opacity: dimmed ? 0.2 : 1,
                      }}
                    />
                  );
                })}
              </div>

              {scrubX === null && pointedRange && (
                <div
                  className="sc-strip__pointed"
                  style={{
                    left: `${clockFraction(pointedRange[0], data.spanStartMs, data.spanEndMs) * 100}%`,
                    width: `${Math.max(
                      0.8,
                      (clockFraction(pointedRange[1], data.spanStartMs, data.spanEndMs) -
                        clockFraction(pointedRange[0], data.spanStartMs, data.spanEndMs)) *
                        100,
                    )}%`,
                  }}
                />
              )}

              {scrubX !== null && (
                <div className="sc-strip__playhead" style={{ left: scrubX }} />
              )}

              {scrubX !== null && scrubMoment && scrubAtMs !== null && (() => {
                const previewFrame = scrubFrame ?? scrubMoment.cover;
                const hasPreviewShot = Boolean(previewFrame);
                const cardW = hasPreviewShot ? 300 : 256;
                return (
                  <div
                    className={`sc-strip-preview${hasPreviewShot ? '' : ' sc-strip-preview--compact'}`}
                    style={{
                      width: cardW,
                      left: Math.max(0, Math.min(stripWidth - cardW, scrubX - cardW / 2)),
                    }}
                  >
                    {hasPreviewShot && (
                      <SimpleShot
                        frame={previewFrame}
                        useWindowCrop
                        scrubMode
                        placeholderText={scrubMoment.appName}
                      />
                    )}
                    <div
                      className="sc-strip-preview__row"
                      style={hasPreviewShot ? undefined : { marginTop: 0 }}
                    >
                      <ThreadMark
                        iconRelPath={scrubMoment.appIcon}
                        colorIndex={scrubMoment.colorIndex}
                        name={scrubMoment.threadName}
                        size={16}
                        isDark={isDark}
                      />
                      <span className="sc-strip-preview__thread">{scrubMoment.threadName}</span>
                      {!hasPreviewShot && (
                        <span style={{ fontSize: 10.5, color: 'var(--sc-ink6)', flexShrink: 0 }}>
                          {isZh ? '未截屏' : 'No capture'}
                        </span>
                      )}
                      <span className="sc-strip-preview__time sc-mono">
                        {formatClockHM(previewFrame?.tsMs ?? scrubAtMs)}
                      </span>
                    </div>
                    <div className="sc-strip-preview__title">
                      {displayPreviewTitle(
                        previewFrame?.subwindowName,
                        scrubMoment.appName,
                        scrubMoment.title,
                      )}
                    </div>
                  </div>
                );
              })()}
            </div>
          </div>

          {/* 各 Thread 区块 */}
          <div className="sc-day__sections">
            {data.threads.map((thread) => {
              const color = markColor(thread.colorIndex, isDark);
              return (
                <section
                  key={thread.key}
                  data-thread-key={thread.key}
                  ref={(el) => {
                    if (el) sectionRefs.current.set(thread.key, el);
                    else sectionRefs.current.delete(thread.key);
                  }}
                  className="sc-thread-sec"
                  onMouseEnter={() => setHoveredThreadKey(thread.key)}
                  onMouseLeave={() => setHoveredThreadKey(null)}
                >
                  <div
                    className="sc-thread-sec__head"
                    onClick={() => onOpenThread(thread.key)}
                  >
                    <div className="sc-thread-sec__left">
                      <span
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: '50%',
                          background: color,
                          flexShrink: 0,
                        }}
                      />
                      <ThreadMark
                        iconRelPath={thread.iconRelPath}
                        colorIndex={thread.colorIndex}
                        name={thread.name}
                        size={19}
                        isDark={isDark}
                      />
                      <span className="sc-thread-sec__name">{thread.name}</span>
                    </div>
                    <span className="sc-thread-sec__dur sc-mono">
                      {formatSimpleDuration(thread.durationMs)}
                    </span>
                  </div>

                  {/* 6px 主题时间分布微条 */}
                  <div className="sc-thread-sec__spark">
                    {thread.segments.map(([s, e], i) => {
                      const left = clockFraction(s, data.spanStartMs, data.spanEndMs) * 100;
                      const right = clockFraction(e, data.spanStartMs, data.spanEndMs) * 100;
                      return (
                        <span
                          key={i}
                          className="sc-thread-sec__spark-seg"
                          style={{
                            left: `${left}%`,
                            width: `${Math.max(0.6, right - left)}%`,
                            background: color,
                          }}
                        />
                      );
                    })}
                  </div>

                  {/* 3 列 16:10 截图卡片；若该主题全天无截屏（如本软件/仅计时应用），改用紧凑文本行避免大片空白占位 */}
                  {thread.moments.some((m) => m.cover) ? (
                    <div className="sc-moments-grid">
                      {thread.moments.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className="sc-moment-card"
                          data-selected={selectedMomentId === m.id ? 'true' : 'false'}
                          onMouseEnter={() => setPointedRange([m.startMs, m.endMs])}
                          onMouseLeave={() => setPointedRange(null)}
                          onClick={() => onSelectMoment(m)}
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
                      ))}
                    </div>
                  ) : (
                    <div className="sc-moments-chips">
                      {thread.moments.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className="sc-moment-chip"
                          data-selected={selectedMomentId === m.id ? 'true' : 'false'}
                          onMouseEnter={() => setPointedRange([m.startMs, m.endMs])}
                          onMouseLeave={() => setPointedRange(null)}
                          onClick={() => onSelectMoment(m)}
                        >
                          <span className="sc-moment-card__time sc-mono">
                            {formatClockHM(m.startMs)}
                          </span>
                          <span className="sc-moment-card__title">{m.title}</span>
                          <span className="sc-moment-chip__dur sc-mono">
                            {formatSimpleDuration(m.durationMs)}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
