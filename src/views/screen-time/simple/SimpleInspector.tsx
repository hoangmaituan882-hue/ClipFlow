// 1:1 复刻 Screencap InspectorView.swift + Lightbox.swift（inspector.png）。

import { ArrowUpRight, Check, ChevronLeft, ChevronRight, Copy, Maximize2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { screenRecord } from '@/lib/ipc';
import { assetUrl, srThumbUrl } from '@/lib/platform';
import type { SimpleFrameRef, SimpleMomentDetailPayload } from '@/lib/types';
import { notify } from '@/ui/overlays';

import {
  formatClockHM,
  formatSimpleDuration,
  markColor,
  SimpleShot,
  ThreadMark,
} from './simpleTheme';

export function SimpleInspector({
  detail,
  selectedFrameId,
  open,
  lightboxOpen,
  isDark,
  isZh,
  onSelectFrame,
  onExpandFrame,
  onClose,
  onOpenThread,
  onMutated,
  onSplit,
  onDeleted,
}: {
  detail: SimpleMomentDetailPayload;
  selectedFrameId: number | null;
  open: boolean;
  lightboxOpen: boolean;
  isDark: boolean;
  isZh: boolean;
  onSelectFrame: (frameId: number) => void;
  onExpandFrame: (frameId: number) => void;
  onClose: () => void;
  onOpenThread: (threadKey: string) => void;
  onMutated: () => void;
  onSplit?: (newMomentId: number, frameId: number) => void;
  onDeleted: () => void;
}) {
  const [moveOpen, setMoveOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [copiedOcr, setCopiedOcr] = useState(false);
  const [preferFullScreen, setPreferFullScreen] = useState(false);
  const moveBoxRef = useRef<HTMLDivElement | null>(null);
  const moveMenuRef = useRef<HTMLDivElement | null>(null);
  const filmstripRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  // 切换时刻或收起侧边栏时重置局部弹层与二次确认状态
  useEffect(() => {
    setMoveOpen(false);
    setConfirmDelete(false);
    setCopiedOcr(false);
    setPreferFullScreen(false);
  }, [detail.moment.id, open]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  // 点击外部或 Esc 收起 Move 菜单
  useEffect(() => {
    if (!moveOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (moveBoxRef.current && !moveBoxRef.current.contains(e.target as Node)) {
        setMoveOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setMoveOpen(false);
      }
    };
    moveMenuRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [moveOpen]);

  const frames = detail.frames;
  const activeIndex = useMemo(() => {
    if (frames.length === 0) return -1;
    const found = frames.findIndex((f) => f.id === selectedFrameId);
    return found >= 0 ? found : Math.floor(frames.length / 2);
  }, [frames, selectedFrameId]);
  const activeFrame: SimpleFrameRef | null =
    activeIndex >= 0 ? frames[activeIndex]! : detail.moment.cover;

  // Inspector 打开且未处于灯箱/输入框时，支持 ← / → 逐帧切换
  useEffect(() => {
    if (!open || lightboxOpen || frames.length <= 1) return;
    const onKey = (e: KeyboardEvent) => {
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) {
        return;
      }
      if (e.key === 'ArrowLeft' && activeIndex > 0) {
        e.preventDefault();
        onSelectFrame(frames[activeIndex - 1]!.id);
      } else if (e.key === 'ArrowRight' && activeIndex < frames.length - 1) {
        e.preventDefault();
        onSelectFrame(frames[activeIndex + 1]!.id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeIndex, frames, lightboxOpen, onSelectFrame, open]);

  // 逐帧切换时平滑将当前胶片缩略图滚入视野居中
  useEffect(() => {
    if (!open) return;
    const strip = filmstripRef.current;
    if (!strip || !activeFrame) return;
    const activeBtn = strip.querySelector<HTMLButtonElement>('[data-active="true"]');
    activeBtn?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  }, [activeFrame, open]);

  const canSplit =
    Boolean(activeFrame) &&
    frames.length >= 2 &&
    activeFrame!.tsMs > detail.moment.startMs + 1000 &&
    activeFrame!.tsMs < detail.moment.endMs - 1000;

  const activePlaceLabel = activeFrame?.domain || detail.moment.domain || activeFrame?.appName || detail.moment.appName;
  const activeUrl = activeFrame?.domain || detail.moment.domain;
  const threadColor = markColor(detail.moment.colorIndex, isDark);

  const handleOpenPlace = (url?: string | null, exePath?: string | null) => {
    void screenRecord.simpleOpenPlace(url ?? null, exePath ?? null).catch(notify.error);
  };

  const handleCopyOcr = () => {
    const text = activeFrame?.ocrText.trim();
    if (!text) return;
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopiedOcr(true);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => setCopiedOcr(false), 1600);
      })
      .catch(notify.error);
  };

  const mutatingRef = useRef(false);

  const handleSplit = () => {
    if (!activeFrame || mutatingRef.current) return;
    mutatingRef.current = true;
    const splitFrameId = activeFrame.id;
    void screenRecord
      .simpleSplitMoment(detail.moment.id, activeFrame.tsMs)
      .then((newId) => {
        notify.success(isZh ? '已从当前帧拆分为新时段' : 'Split into a new moment');
        if (onSplit) onSplit(newId, splitFrameId);
        else onMutated();
      })
      .catch(notify.error)
      .finally(() => {
        mutatingRef.current = false;
      });
  };

  const handleNotThisThread = () => {
    if (mutatingRef.current) return;
    mutatingRef.current = true;
    void screenRecord
      .simpleNotThisThread(detail.moment.sessionIds)
      .then(() => {
        notify.success(isZh ? '已从该主题移出' : 'Moved out of this thread');
        onMutated();
      })
      .catch(notify.error)
      .finally(() => {
        mutatingRef.current = false;
      });
  };

  const handleDelete = () => {
    if (mutatingRef.current) return;
    mutatingRef.current = true;
    void screenRecord
      .simpleDeleteMoment(detail.moment.sessionIds)
      .then(() => {
        setConfirmDelete(false);
        notify.success(isZh ? '已删除该时刻与对应帧' : 'Moment deleted');
        onDeleted();
      })
      .catch(notify.error)
      .finally(() => {
        mutatingRef.current = false;
      });
  };

  const handleMove = (targetKey: string | null, newName?: string) => {
    if (mutatingRef.current) return;
    mutatingRef.current = true;
    setMoveOpen(false);
    void screenRecord
      .simpleMoveMoment(detail.moment.sessionIds, targetKey, newName ?? null)
      .then(() => {
        notify.success(isZh ? '已移动到目标主题' : 'Moved to thread');
        onMutated();
      })
      .catch(notify.error)
      .finally(() => {
        mutatingRef.current = false;
      });
  };

  return (
    <aside className="sc-inspector">
      <div key={detail.moment.id} className="sc-insp__body">
      {/* 可放大主图（ExpandableScreenshot；有窗口裁剪框时默认干净窗景，支持一键切换全屏） */}
      {activeFrame ? (
        <div
          className="sc-insp__expand"
          title={isZh ? '点击或按空格放大查看' : 'Expand  Space'}
          onClick={() => onExpandFrame(activeFrame.id)}
        >
          <SimpleShot
            frame={activeFrame}
            fullRes
            keepVisibleOnSwitch
            useWindowCrop={!preferFullScreen}
            placeholderText={detail.moment.appName}
          />
          {activeFrame.windowCrop && (
            <button
              type="button"
              className="sc-insp__crop-btn"
              onClick={(e) => {
                e.stopPropagation();
                setPreferFullScreen((v) => !v);
              }}
            >
              {preferFullScreen
                ? isZh
                  ? '切回窗口裁剪'
                  : 'Window crop'
                : isZh
                  ? '查看全屏'
                  : 'Full screen'}
            </button>
          )}
          <span className="sc-insp__expand-btn">
            <Maximize2 size={12} strokeWidth={2} />
          </span>
        </div>
      ) : (
        <div className="sc-insp__no-shot">
          <span>
            {isZh
              ? '该时段未保存截屏（仅记录了活跃时长）'
              : 'No screenshot captured for this moment (duration tracked only)'}
          </span>
        </div>
      )}

      {/* 横向胶片条 */}
      {frames.length > 1 && (
        <div ref={filmstripRef} className="sc-filmstrip">
          {frames.map((f) => {
            const thumb = srThumbUrl(f.id, f.fileRev, f.relPath);
            const fallback = assetUrl(f.relPath);
            return (
              <button
                key={f.id}
                type="button"
                className="sc-filmstrip__item"
                data-active={activeFrame?.id === f.id ? 'true' : 'false'}
                onClick={() => onSelectFrame(f.id)}
              >
                {thumb && (
                  <img
                    src={thumb}
                    alt=""
                    loading="lazy"
                    draggable={false}
                    onError={(e) => {
                      const img = e.currentTarget;
                      if (fallback && img.src !== fallback && img.dataset.fb !== '1') {
                        img.dataset.fb = '1';
                        img.src = fallback;
                      } else {
                        img.style.visibility = 'hidden';
                      }
                    }}
                  />
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* PlaceLink 胶囊 + 右侧静默关闭按钮 */}
      <div className="sc-insp__place-bar">
        <button
          type="button"
          className="sc-place-link"
          onClick={() => handleOpenPlace(activeUrl, detail.moment.exePath)}
        >
          <ThreadMark
            iconRelPath={detail.moment.appIcon}
            colorIndex={detail.moment.colorIndex}
            name={activePlaceLabel}
            size={16}
            isDark={isDark}
          />
          <span className="sc-place-link__text">{activePlaceLabel}</span>
          <ArrowUpRight size={12} strokeWidth={2} style={{ color: 'var(--sc-ink5)', flexShrink: 0 }} />
        </button>
        <button
          type="button"
          className="sc-round-btn"
          title={isZh ? '关闭详情  Esc' : 'Close inspector  Esc'}
          aria-label={isZh ? '关闭详情' : 'Close inspector'}
          onClick={onClose}
        >
          <X size={13} strokeWidth={2} />
        </button>
      </div>

      {/* 标题与时间（当 5min 动态归纳摘要替换了 caption 时，同时展示静默原始窗口名便于溯源） */}
      <h2 className="sc-insp__caption" title={detail.moment.rawTitle ?? undefined}>
        {detail.moment.caption}
      </h2>
      {detail.moment.rawTitle &&
        detail.moment.rawTitle !== detail.moment.caption &&
        !detail.moment.rawTitle.startsWith(detail.moment.caption) && (
          <p className="sc-insp__raw-title" title={detail.moment.rawTitle}>
            {detail.moment.rawTitle}
          </p>
        )}
      <p className="sc-insp__time sc-mono">
        {formatClockHM(detail.moment.startMs)}–{formatClockHM(detail.moment.endMs)} ·{' '}
        {formatSimpleDuration(detail.moment.durationMs)} ·{' '}
        {isZh ? `${frames.length} 帧` : `${frames.length} captures`}
        {frames.length > 1 && activeFrame ? ` · ${formatClockHM(activeFrame.tsMs)}` : ''}
      </p>

      {/* Thread 归属与 Move… */}
      <div ref={moveBoxRef} className="sc-insp__sec" style={{ position: 'relative' }}>
        <span className="sc-section-label">{isZh ? '主题' : 'Thread'}</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="sc-thread-chip"
            title={isZh ? '查看该主题全部记录' : 'Open thread'}
            onClick={() => onOpenThread(detail.moment.threadKey)}
          >
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: threadColor,
                flexShrink: 0,
              }}
            />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {detail.moment.threadName}
            </span>
          </button>
          <button
            type="button"
            className="sc-outline-pill"
            onClick={() => setMoveOpen((v) => !v)}
          >
            {isZh ? '移动…' : 'Move…'}
          </button>
        </div>

        {moveOpen && (
          <div ref={moveMenuRef} className="sc-popover-menu" style={{ top: 'calc(100% + 6px)', left: 0 }}>
            {detail.availableThreads.map((opt) => {
              const isCurrent = opt.key === detail.moment.threadKey;
              return (
                <button
                  key={opt.key}
                  type="button"
                  disabled={isCurrent}
                  className="sc-popover-menu__item"
                  onClick={() => handleMove(opt.key)}
                >
                  <span
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: markColor(opt.colorIndex, isDark),
                      flexShrink: 0,
                    }}
                  />
                  <span
                    style={{
                      flex: 1,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {opt.name}
                  </span>
                  {isCurrent && <Check size={12} strokeWidth={2.2} style={{ flexShrink: 0 }} />}
                </button>
              );
            })}
            <div style={{ height: 1, background: 'var(--sc-hairline)', margin: '4px 6px' }} />
            <button
              type="button"
              className="sc-popover-menu__item"
              onClick={() => handleMove(null, detail.moment.title)}
            >
              {isZh ? '+ 新建为独立主题' : '+ New thread'}
            </button>
          </div>
        )}
      </div>

      {/* Apps and sites */}
      {detail.places.length > 0 && (
        <div className="sc-insp__sec">
          <span className="sc-section-label">{isZh ? '应用与站点' : 'Apps and sites'}</span>
          <div>
            {detail.places.map((pl) => (
              <button
                key={`${pl.label}-${pl.appName}`}
                type="button"
                className="sc-place-row"
                onClick={() => handleOpenPlace(pl.domain, pl.exePath)}
              >
                <ThreadMark
                  iconRelPath={pl.appIcon}
                  colorIndex={detail.moment.colorIndex}
                  name={pl.label}
                  size={18}
                  isDark={isDark}
                />
                <span
                  style={{
                    fontSize: 13,
                    color: 'var(--sc-ink2)',
                    flex: 1,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {pl.label}
                </span>
                <ArrowUpRight size={11} strokeWidth={2} className="sc-place-row__arrow" />
                <span className="sc-mono" style={{ fontSize: 11.5, color: 'var(--sc-ink5)' }}>
                  {formatSimpleDuration(pl.durationMs)}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Text on screen (OCR) */}
      {activeFrame && activeFrame.ocrText.trim().length > 0 && (
        <div className="sc-insp__sec">
          <div className="sc-ocr-head">
            <span className="sc-section-label">{isZh ? '画面文字' : 'Text on screen'}</span>
            <button
              type="button"
              className="sc-ocr-copy-btn"
              onClick={handleCopyOcr}
            >
              {copiedOcr ? (
                <>
                  <Check size={11} strokeWidth={2.2} />
                  <span>{isZh ? '已复制' : 'Copied'}</span>
                </>
              ) : (
                <>
                  <Copy size={11} strokeWidth={1.9} />
                  <span>{isZh ? '复制' : 'Copy'}</span>
                </>
              )}
            </button>
          </div>
          <div className="sc-ocr-box">{activeFrame.ocrText.trim().slice(0, 700)}</div>
        </div>
      )}

      {/* Actions */}
      <div className="sc-insp__actions">
        <button
          type="button"
          className="sc-pill"
          disabled={!canSplit}
          title={
            canSplit
              ? isZh
                ? '在当前所选画面处拆分为两个时段'
                : 'End the activity before the selected screenshot'
              : isZh
                ? '请选择中间帧后再拆分'
                : 'Select an interior screenshot to split'
          }
          onClick={handleSplit}
        >
          {isZh ? '在此拆分' : 'Split here'}
        </button>
        <button type="button" className="sc-pill" onClick={handleNotThisThread}>
          {isZh ? '不属于此主题' : 'Not this thread'}
        </button>
        <span style={{ flex: 1 }} />
        {confirmDelete ? (
          <button
            type="button"
            className="sc-pill sc-pill--destructive"
            onClick={handleDelete}
          >
            {isZh ? '确认删除' : 'Confirm'}
          </button>
        ) : (
          <button
            type="button"
            className="sc-pill sc-pill--destructive"
            onClick={() => setConfirmDelete(true)}
          >
            {isZh ? '删除' : 'Delete'}
          </button>
        )}
      </div>
      </div>
    </aside>
  );
}

/** 1:1 复刻 Lightbox.swift（覆盖整个窗口，←/→ 切帧，Space / Esc 关闭） */
export function SimpleLightbox({
  detail,
  expandedFrameId,
  isDark,
  onSelectFrame,
  onClose,
}: {
  detail: SimpleMomentDetailPayload;
  expandedFrameId: number;
  isDark: boolean;
  onSelectFrame: (frameId: number) => void;
  onClose: () => void;
}) {
  const frames = useMemo(
    () => (detail.frames.length > 0 ? detail.frames : detail.moment.cover ? [detail.moment.cover] : []),
    [detail.frames, detail.moment.cover],
  );
  const idx = Math.max(0, frames.findIndex((f) => f.id === expandedFrameId));
  const current = frames[idx] ?? frames[0] ?? null;
  const lbStripRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const strip = lbStripRef.current;
    if (!strip || !current) return;
    const activeBtn = strip.querySelector<HTMLButtonElement>('[data-active="true"]');
    activeBtn?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  }, [current]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const active = document.activeElement as HTMLElement | null;
      const inInput = Boolean(
        active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable),
      );
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (inInput) return;
      if (e.key === ' ') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowLeft' && idx > 0) {
        e.preventDefault();
        onSelectFrame(frames[idx - 1]!.id);
      } else if (e.key === 'ArrowRight' && idx < frames.length - 1) {
        e.preventDefault();
        onSelectFrame(frames[idx + 1]!.id);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [frames, idx, onClose, onSelectFrame]);

  if (!current) return null;
  const fullSrc = assetUrl(current.relPath) ?? srThumbUrl(current.id, current.fileRev, current.relPath, 760);
  const fullFallback = srThumbUrl(current.id, current.fileRev, current.relPath, 760);

  return (
    <div className="sc-lightbox">
      <div className="sc-lightbox__bar">
        <ThreadMark
          iconRelPath={detail.moment.appIcon}
          colorIndex={detail.moment.colorIndex}
          name={detail.moment.threadName}
          size={22}
          isDark={isDark}
        />
        <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--sc-ink2)' }}>
          {detail.moment.threadName}
        </span>
        <span
          style={{
            fontSize: 13,
            color: 'var(--sc-ink4)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {detail.moment.title}
        </span>
        <span style={{ flex: 1 }} />
        {frames.length > 1 && (
          <span className="sc-mono" style={{ fontSize: 11.5, color: 'var(--sc-ink5)' }}>
            {idx + 1} / {frames.length}
          </span>
        )}
        <span className="sc-mono" style={{ fontSize: 12, color: 'var(--sc-ink4)' }}>
          {formatClockHM(current.tsMs)}
        </span>
        <button
          type="button"
          className="sc-round-btn"
          style={{ width: 28, height: 28 }}
          onClick={onClose}
        >
          <X size={14} strokeWidth={1.8} />
        </button>
      </div>

      <div
        className="sc-lightbox__stage"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        <button
          type="button"
          className="sc-round-btn"
          style={{ width: 32, height: 32 }}
          disabled={idx <= 0}
          onClick={() => idx > 0 && onSelectFrame(frames[idx - 1]!.id)}
        >
          <ChevronLeft size={16} strokeWidth={1.8} />
        </button>

        <div
          className="sc-lightbox__img-wrap"
          onClick={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          {fullSrc && (
            <img
              key={current.id}
              src={fullSrc}
              alt=""
              className="sc-lightbox__img"
              draggable={false}
              onError={(e) => {
                const img = e.currentTarget;
                if (fullFallback && img.src !== fullFallback && img.dataset.fb !== '1') {
                  img.dataset.fb = '1';
                  img.src = fullFallback;
                } else {
                  img.style.visibility = 'hidden';
                }
              }}
            />
          )}
        </div>

        <button
          type="button"
          className="sc-round-btn"
          style={{ width: 32, height: 32 }}
          disabled={idx >= frames.length - 1}
          onClick={() => idx < frames.length - 1 && onSelectFrame(frames[idx + 1]!.id)}
        >
          <ChevronRight size={16} strokeWidth={1.8} />
        </button>
      </div>

      <div ref={lbStripRef} className="sc-lightbox__strip">
        {frames.map((f) => {
          const t = srThumbUrl(f.id, f.fileRev, f.relPath);
          const fb = assetUrl(f.relPath);
          return (
            <button
              key={f.id}
              type="button"
              className="sc-lightbox__thumb"
              data-active={f.id === current.id ? 'true' : 'false'}
              onClick={() => onSelectFrame(f.id)}
            >
              {t && (
                <img
                  src={t}
                  alt=""
                  loading="lazy"
                  draggable={false}
                  onError={(e) => {
                    const img = e.currentTarget;
                    if (fb && img.src !== fb && img.dataset.fb !== '1') {
                      img.dataset.fb = '1';
                      img.src = fb;
                    } else {
                      img.style.visibility = 'hidden';
                    }
                  }}
                />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
