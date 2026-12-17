import { Download, Film, Pause, Play, RefreshCw, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { assetUrl, srThumbUrl } from '@/lib/platform';
import type { SrFrameItem } from '@/lib/types';
import { AutoHeight, Segmented } from '@/ui/controls';
import { notify } from '@/ui/overlays';

import { formatClock } from '../format';

type ReplayState = 'idle' | 'building' | 'ready';

const RANGE_OPTIONS = [1, 2, 3, 7] as const;
const SPEED_OPTIONS = [4, 8, 16] as const;
export const REPLAY_SAMPLE_CAP = 800;
export const GIF_EXPORT_SAMPLE_CAP = 180;

/** 返回回放与 GIF 导出的透明采样摘要（P2-07）。 */
export function describeReplaySampling(opts: {
  loadedCount: number;
  trimmedCount: number;
  knownDayCount?: number;
  rangeDays: number;
}): { replaySampled: boolean; gifSampled: boolean; gifTargetCount: number } {
  const replaySampled =
    opts.loadedCount >= REPLAY_SAMPLE_CAP ||
    (opts.rangeDays === 1 && typeof opts.knownDayCount === 'number' && opts.knownDayCount > opts.loadedCount);
  const gifSampled = opts.trimmedCount > GIF_EXPORT_SAMPLE_CAP;
  return {
    replaySampled,
    gifSampled,
    gifTargetCount: Math.min(opts.trimmedCount, GIF_EXPORT_SAMPLE_CAP),
  };
}

/** 生产回放请求代次控制器：切换日期/应用/范围或卸载时失效旧代次，彻底阻断慢请求迟到写串范围（B4 / P2-07）。 */
export function createReplayBuildController() {
  let seq = 0;
  return {
    begin(): number {
      seq += 1;
      return seq;
    },
    invalidate(): void {
      seq += 1;
    },
    isCurrent(token: number): boolean {
      return token === seq;
    },
  };
}

export function ReplayCard({
  endDayKey,
  appId = null,
  title,
  compact = false,
  frameCount,
  onInspectFrame,
}: {
  endDayKey: string;
  appId?: number | null;
  title: string;
  compact?: boolean;
  frameCount?: number;
  onInspectFrame?: (frame: SrFrameItem, all: SrFrameItem[]) => void;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const [rangeDays, setRangeDays] = useState<number>(1);
  const [state, setState] = useState<ReplayState>('idle');
  const [showSpinner, setShowSpinner] = useState(false);
  const [frames, setFrames] = useState<SrFrameItem[]>([]);
  const [trimStart, setTrimStart] = useState(0);
  const [trimEnd, setTrimEnd] = useState(0);
  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [fps, setFps] = useState<number>(8);
  const [exporting, setExporting] = useState(false);
  const buildCtrlRef = useRef(createReplayBuildController());

  // 切换日期、应用、范围或卸载时递增制作代次，彻底丢弃迟到响应防串范围（B4 / P2-07）
  useEffect(() => {
    const ctrl = buildCtrlRef.current;
    ctrl.invalidate();
    setState('idle');
    setShowSpinner(false);
    setPlaying(false);
    setFrames([]);
    return () => {
      ctrl.invalidate();
    };
  }, [endDayKey, appId, rangeDays]);

  // 回放定时器
  useEffect(() => {
    if (!playing || state !== 'ready' || frames.length === 0) return;
    const interval = Math.max(45, Math.round(1000 / fps));
    const id = window.setInterval(() => {
      setCursor((cur) => (cur >= trimEnd ? trimStart : cur + 1));
    }, interval);
    return () => window.clearInterval(id);
  }, [playing, state, frames.length, fps, trimStart, trimEnd]);

  const handleBuild = async () => {
    const ctrl = buildCtrlRef.current;
    const mySeq = ctrl.begin();
    setState('building');
    setShowSpinner(false);
    // 150ms 延迟显现加载圈（遵循 HIG，防止快图闪圈）
    const spinTimer = window.setTimeout(() => {
      if (ctrl.isCurrent(mySeq)) setShowSpinner(true);
    }, 150);
    try {
      const list = await screenRecord.replayFrames(endDayKey, rangeDays, appId);
      if (!ctrl.isCurrent(mySeq)) return;
      setFrames(list);
      setTrimStart(0);
      setTrimEnd(Math.max(0, list.length - 1));
      setCursor(0);
      setState('ready');
    } catch (err) {
      if (!ctrl.isCurrent(mySeq)) return;
      notify.error(err);
      setState('idle');
    } finally {
      window.clearTimeout(spinTimer);
      if (ctrl.isCurrent(mySeq)) {
        setShowSpinner(false);
      }
    }
  };

  const trimmedFrames = useMemo(
    () => frames.slice(trimStart, Math.max(trimStart, trimEnd) + 1),
    [frames, trimStart, trimEnd],
  );
  const activeFrame = frames[cursor] ?? trimmedFrames[0] ?? null;
  const estSecs = trimmedFrames.length > 0 ? Math.max(1, Math.round(trimmedFrames.length / fps)) : 0;
  const sampling = useMemo(
    () =>
      describeReplaySampling({
        loadedCount: frames.length,
        trimmedCount: trimmedFrames.length,
        knownDayCount: frameCount,
        rangeDays,
      }),
    [frames.length, trimmedFrames.length, frameCount, rangeDays],
  );

  const handleExport = async () => {
    if (trimmedFrames.length === 0) return;
    setExporting(true);
    try {
      const path = await screenRecord.exportReplayGif(
        trimmedFrames.map((f) => f.relPath),
        fps,
      );
      notify.success(
        sampling.gifSampled
          ? isZh
            ? `已均匀采样 ${sampling.gifTargetCount} 帧导出延时 GIF：${path}`
            : `Exported GIF (sampled ${sampling.gifTargetCount} of ${trimmedFrames.length} frames): ${path}`
          : isZh
            ? `已导出延时回放：${path}`
            : `Exported GIF: ${path}`,
      );
    } catch (err) {
      notify.error(err);
    } finally {
      setExporting(false);
    }
  };

  return (
    <article className={`st-card${compact && state === 'idle' ? ' st-replay-strip' : ''}`}>
      <div className="st-card__head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <Film size={15} strokeWidth={1.6} style={{ color: 'var(--st-accent)', flex: 'none' }} />
          <h3 className="st-card__title">{title}</h3>
          {typeof frameCount === 'number' && frameCount > 0 && state === 'idle' && (
            <span className="st-card__meta cn-numeric">
              {isZh ? `${frameCount} 帧` : `${frameCount} frames`}
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <Segmented
            value={String(rangeDays)}
            onChange={(v) => setRangeDays(Number(v))}
            options={RANGE_OPTIONS.map((d) => ({
              value: String(d),
              label: isZh ? (d === 1 ? '1天' : `${d}天`) : `${d}d`,
            }))}
          />
          {compact && state === 'idle' && (
            <button type="button" className="st-pill-btn st-pill-btn--primary" onClick={() => void handleBuild()}>
              <Play size={12} strokeWidth={1.8} />
              <span>{isZh ? '制作回放' : 'Build'}</span>
            </button>
          )}
          {compact && state === 'ready' && (
            <button
              type="button"
              className="st-icon-btn"
              style={{ width: 26, height: 26 }}
              aria-label={isZh ? '收起回放' : 'Collapse replay'}
              onClick={() => {
                setPlaying(false);
                setState('idle');
              }}
            >
              <X size={14} strokeWidth={1.6} />
            </button>
          )}
        </div>
      </div>

      <AutoHeight>
      {state === 'idle' && !compact && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '12px 14px',
            borderRadius: 12,
            background: 'var(--st-card-subtle)',
            boxShadow: 'inset 0 0 0 0.5px var(--st-line)',
          }}
        >
          <span style={{ fontSize: 12.5, color: 'var(--st-ink-2)' }}>
            {isZh
              ? `近 ${rangeDays} 天延时回放，支持区间裁剪与 GIF 导出`
              : `${rangeDays}d timelapse with trim and GIF export`}
          </span>
          <button type="button" className="st-pill-btn st-pill-btn--primary" onClick={() => void handleBuild()}>
            <Film size={13} />
            <span>{isZh ? '制作回放' : 'Build Replay'}</span>
          </button>
        </div>
      )}

      {state === 'building' && (
        <div className="st-empty" style={{ padding: '18px 12px' }}>
          <span style={{ fontSize: 12.5, color: 'var(--st-ink-2)' }}>
            {showSpinner ? (isZh ? '正在准备帧序列…' : 'Loading frames…') : ' '}
          </span>
        </div>
      )}

      {state === 'ready' && frames.length === 0 && (
        <div className="st-empty" style={{ padding: '18px 12px' }}>
          <span style={{ fontSize: 12.5, color: 'var(--st-ink-3)' }}>
            {isZh ? '这段时间没有截屏记录' : 'No captured frames in this range'}
          </span>
        </div>
      )}

      {state === 'ready' && frames.length > 0 && activeFrame && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {/* 主预览帧 */}
          <div
            style={{
              position: 'relative',
              borderRadius: 12,
              overflow: 'hidden',
              background: '#0d0d10',
              aspectRatio: '16 / 9',
              maxHeight: 340,
              cursor: onInspectFrame ? 'zoom-in' : 'default',
            }}
            onClick={() => onInspectFrame?.(activeFrame, frames)}
          >
            <img
              src={assetUrl(activeFrame.relPath)}
              alt=""
              className="st-sensitive"
              style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
            />
            <div
              style={{
                position: 'absolute',
                left: 10,
                bottom: 10,
                padding: '4px 10px',
                borderRadius: 999,
                background: 'rgba(18, 18, 22, 0.72)',
                color: '#fff',
                fontSize: 11.5,
                display: 'flex',
                gap: 8,
              }}
              className="cn-numeric"
            >
              <span>{formatClock(activeFrame.tsMs)}</span>
              <span className="st-sensitive">{activeFrame.appName}</span>
              <span>
                {cursor + 1}/{frames.length}
              </span>
            </div>
          </div>

          {/* Tau 非破坏性去饱和裁剪胶片轨：外侧帧自动降饱和并保留上下文 */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: `repeat(${Math.min(frames.length, 24)}, minmax(0, 1fr))`,
              gap: 2,
              height: 40,
              borderRadius: 8,
              overflow: 'hidden',
              padding: 2,
              background: 'var(--st-card-subtle)',
              boxShadow: 'inset 0 0 0 0.5px var(--st-line)',
            }}
          >
            {sampleStrip(frames, 24).map(({ frame, origIndex }) => {
              const outside = origIndex < trimStart || origIndex > trimEnd;
              const isCur = Math.abs(origIndex - cursor) <= Math.max(0, Math.floor(frames.length / 48));
              return (
                <button
                  key={frame.id}
                  type="button"
                  onClick={() => setCursor(origIndex)}
                  style={{
                    position: 'relative',
                    overflow: 'hidden',
                    borderRadius: 4,
                    padding: 0,
                    filter: outside ? 'grayscale(1) opacity(0.32)' : 'none',
                    outline: isCur ? '2px solid var(--st-accent)' : 'none',
                    transition: 'filter 180ms ease',
                  }}
                >
                  <img
                    src={srThumbUrl(frame.id, frame.fileRev, frame.relPath)}
                    alt=""
                    loading="lazy"
                    className="st-sensitive"
                    style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                  />
                </button>
              );
            })}
          </div>

          {/* 起止裁剪滑块 + 播控与合成换算条 */}
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
            <button
              type="button"
              className="st-pill-btn st-pill-btn--primary"
              onClick={() => setPlaying((p) => !p)}
            >
              {playing ? <Pause size={13} /> : <Play size={13} />}
              <span>{playing ? (isZh ? '暂停' : 'Pause') : isZh ? '播放' : 'Play'}</span>
            </button>

            <Segmented
              value={String(fps)}
              onChange={(v) => setFps(Number(v))}
              options={SPEED_OPTIONS.map((sp) => ({
                value: String(sp),
                label: `${sp} fps`,
              }))}
            />

            {frames.length > 2 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: '1 1 180px' }}>
                <input
                  type="range"
                  min={0}
                  max={Math.max(0, trimEnd - 1)}
                  value={trimStart}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setTrimStart(v);
                    if (cursor < v) setCursor(v);
                  }}
                  aria-label="Trim start"
                  style={{ flex: 1 }}
                />
                <input
                  type="range"
                  min={Math.min(frames.length - 1, trimStart + 1)}
                  max={frames.length - 1}
                  value={trimEnd}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setTrimEnd(v);
                    if (cursor > v) setCursor(v);
                  }}
                  aria-label="Trim end"
                  style={{ flex: 1 }}
                />
              </div>
            )}

            <span className="cn-numeric" style={{ fontSize: 11.5, color: 'var(--st-ink-3)' }}>
              {trimmedFrames.length} {isZh ? '帧' : 'frames'} · ~{estSecs}s
              {sampling.replaySampled
                ? isZh
                  ? ` · 回放已均匀采样（上限 ${REPLAY_SAMPLE_CAP} 帧）`
                  : ` · Replay sampled (cap ${REPLAY_SAMPLE_CAP})`
                : ''}
              {sampling.gifSampled
                ? isZh
                  ? ` · GIF 将均匀采样至 ${GIF_EXPORT_SAMPLE_CAP} 帧`
                  : ` · GIF samples to ${GIF_EXPORT_SAMPLE_CAP} frames`
                : ''}
            </span>

            <button type="button" className="st-pill-btn" onClick={() => void handleBuild()}>
              <RefreshCw size={12} />
            </button>

            <button
              type="button"
              className="st-pill-btn"
              disabled={exporting || trimmedFrames.length === 0}
              onClick={() => void handleExport()}
            >
              <Download size={13} />
              <span>{exporting ? '…' : 'GIF'}</span>
            </button>
          </div>
        </div>
      )}
      </AutoHeight>
    </article>
  );
}

function sampleStrip(frames: SrFrameItem[], maxCount: number): { frame: SrFrameItem; origIndex: number }[] {
  if (frames.length <= maxCount) {
    return frames.map((frame, origIndex) => ({ frame, origIndex }));
  }
  const out: { frame: SrFrameItem; origIndex: number }[] = [];
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.min(frames.length - 1, Math.round((i / (maxCount - 1)) * (frames.length - 1)));
    out.push({ frame: frames[idx]!, origIndex: idx });
  }
  return out;
}
