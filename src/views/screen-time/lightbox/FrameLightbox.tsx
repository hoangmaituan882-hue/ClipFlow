// 默认纯大图预览（遵循 img.decode() 零闪烁揭示、可选展开 i 详情抽屉、星标收藏留存、
// 一键复制 OCR / 复制原图 / 截此帧记便签、✦ 问此帧、局部敏感涂黑透视提示）。

import {
  ChevronLeft,
  ChevronRight,
  Copy,
  FileText,
  Film,
  Image as ImageIcon,
  Info,
  Shield,
  Sparkles,
  Star,
  StickyNote,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { clipboard, screenRecord } from '@/lib/ipc';
import { useRecedeBackdrop } from '@/lib/motion';
import { assetUrl } from '@/lib/platform';
import type { SrFrameItem } from '@/lib/types';
import { notify } from '@/ui/overlays';

import { fallbackColorForName, formatBytes, formatClock } from '../format';

function formatClockWithSecs(tsMs: number): string {
  const d = new Date(tsMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(
    d.getSeconds(),
  ).padStart(2, '0')}`;
}

function formatDateTag(tsMs: number, lang: string): string {
  const d = new Date(tsMs);
  if (lang.startsWith('zh')) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return d.toLocaleDateString(lang, { month: 'short', day: 'numeric' });
}

export function FrameLightbox({
  frames,
  initialIndex,
  onClose,
  onAskFrame,
  onDeleted,
  onStarChanged,
}: {
  frames: SrFrameItem[];
  initialIndex: number;
  onClose: () => void;
  onAskFrame?: (frame: SrFrameItem) => void;
  onDeleted?: (frameId: number) => void;
  onStarChanged?: (frameId: number, starred: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const [index, setIndex] = useState(Math.max(0, Math.min(frames.length - 1, initialIndex)));
  const [infoOpen, setInfoOpen] = useState(false);
  const [filmstripOpen, setFilmstripOpen] = useState(frames.length > 1);
  const [decodedUrl, setDecodedUrl] = useState<string | null>(null);
  const [starMap, setStarMap] = useState<Record<number, boolean>>({});
  const [noteBusy, setNoteBusy] = useState(false);
  const [copyImgBusy, setCopyImgBusy] = useState(false);
  const activeThumbRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useRecedeBackdrop(true);

  // 打开时移入焦点并在关闭时归还给触发元素（遵循无障碍对话框焦点规范）
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      if (prev && prev.isConnected) prev.focus({ preventScroll: true });
    };
  }, []);

  const frame = frames[index] ?? null;
  const rawUrl = assetUrl(frame?.relPath);
  const isStarred = frame ? (starMap[frame.id] ?? Boolean(frame.starred)) : false;

  // 胶片条当前激活帧居中平滑滚动
  useEffect(() => {
    activeThumbRef.current?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  }, [index, filmstripOpen]);

  // 超长帧列表取以当前帧为中心的 60 帧滑动窗口，保证 60fps 胶片条流畅度
  const filmWindow = useMemo(() => {
    if (frames.length <= 60) {
      return { start: 0, items: frames };
    }
    const half = 30;
    let start = Math.max(0, index - half);
    if (start + 60 > frames.length) start = Math.max(0, frames.length - 60);
    return { start, items: frames.slice(start, start + 60) };
  }, [frames, index]);

  // LUCI 胶片底部分段色块进度条（按连续同应用聚合）
  const trackRuns = useMemo(() => {
    const runs: { key: string; appName: string; color: string; count: number; startIdx: number }[] = [];
    for (let i = 0; i < frames.length; i += 1) {
      const f = frames[i]!;
      const prev = runs[runs.length - 1];
      if (prev && prev.appName === f.appName) {
        prev.count += 1;
      } else {
        runs.push({
          key: `${f.appName}-${i}`,
          appName: f.appName,
          color: fallbackColorForName(f.appName),
          count: 1,
          startIdx: i,
        });
      }
    }
    return runs;
  }, [frames]);

  // 先 img.decode() 再切换展示地址，彻底杜绝大图白闪
  useEffect(() => {
    if (!rawUrl) return;
    let alive = true;
    const probe = new Image();
    probe.src = rawUrl;
    const apply = () => {
      if (alive) setDecodedUrl(rawUrl);
    };
    if (typeof probe.decode === 'function') {
      probe.decode().then(apply, apply);
    } else {
      probe.onload = apply;
    }
    return () => {
      alive = false;
    };
  }, [rawUrl]);

  const handleToggleStar = useCallback(async () => {
    if (!frame) return;
    const next = !isStarred;
    setStarMap((prev) => ({ ...prev, [frame.id]: next }));
    try {
      await screenRecord.toggleFrameStar(frame.id, next);
      onStarChanged?.(frame.id, next);
      notify.success(
        next
          ? isZh
            ? '已标星收藏（自动维护时不压缩也不删除）'
            : 'Frame starred (kept during maintenance)'
          : isZh
            ? '已取消收藏'
            : 'Star removed',
      );
    } catch (err) {
      setStarMap((prev) => ({ ...prev, [frame.id]: !next }));
      notify.error(err);
    }
  }, [frame, isStarred, isZh, onStarChanged]);

  const handleCopyOcr = useCallback(async () => {
    if (!frame?.ocrText.trim()) return;
    try {
      await clipboard.copyText(frame.ocrText.trim());
      notify.success(isZh ? '已复制画面 OCR 文字' : 'OCR text copied');
    } catch (err) {
      notify.error(err);
    }
  }, [frame, isZh]);

  const handleCopyImage = useCallback(async () => {
    if (!frame || copyImgBusy) return;
    setCopyImgBusy(true);
    try {
      await screenRecord.copyFrameImage(frame.id);
      notify.success(isZh ? '已复制截帧原图到剪贴板' : 'Frame image copied');
    } catch (err) {
      notify.error(err);
    } finally {
      setCopyImgBusy(false);
    }
  }, [copyImgBusy, frame, isZh]);

  const handleToNote = useCallback(async () => {
    if (!frame || noteBusy) return;
    setNoteBusy(true);
    try {
      await screenRecord.frameToNote(frame.id);
      notify.success(isZh ? '已将截帧与文字生成便签并打开' : 'Saved frame to new note');
    } catch (err) {
      notify.error(err);
    } finally {
      setNoteBusy(false);
    }
  }, [frame, isZh, noteBusy]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === ' ') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowLeft') setIndex((i) => Math.max(0, i - 1));
      else if (e.key === 'ArrowRight') setIndex((i) => Math.min(frames.length - 1, i + 1));
      else if (e.key.toLowerCase() === 'i') setInfoOpen((v) => !v);
      else if (e.key.toLowerCase() === 'f') setFilmstripOpen((v) => !v);
      else if (e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleToggleStar();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [frames.length, handleToggleStar, onClose]);

  if (!frame || typeof document === 'undefined') return null;

  const redactionCount = (() => {
    if (!frame.redactionsJson) return 0;
    try {
      const parsed = JSON.parse(frame.redactionsJson);
      return Array.isArray(parsed) ? parsed.length : 0;
    } catch {
      return 0;
    }
  })();

  const handleDelete = async () => {
    try {
      await screenRecord.deleteFrame(frame.id);
      onDeleted?.(frame.id);
      if (frames.length <= 1) onClose();
      else setIndex((i) => Math.min(i, frames.length - 2));
    } catch (err) {
      notify.error(err);
    }
  };

  const hasOcr = frame.ocrText.trim().length > 0;

  return createPortal(
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="st-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={isZh ? `${frame.appName} 画面预览` : `${frame.appName} moment viewer`}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1420,
        background: 'rgba(10, 10, 13, 0.92)',
        display: 'flex',
        flexDirection: 'column',
        color: '#f5f5f7',
        outline: 'none',
      }}
      onClick={onClose}
    >
      {/* LUCI 风格瞬间浏览顶栏（大号秒级时钟 + 应用徽章 + 日期 + 生产力三件套 + 暖金「问此瞬间」） */}
      <div
        style={{
          height: 54,
          padding: '0 16px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <strong
            className="cn-numeric"
            style={{ fontSize: 16, fontWeight: 700, letterSpacing: '-0.02em', color: '#fff', whiteSpace: 'nowrap' }}
          >
            {formatClockWithSecs(frame.tsMs)}
          </strong>
          <span
            className="st-stage-chip st-sensitive"
            style={{
              background: `${fallbackColorForName(frame.appName)}2e`,
              color: '#fff',
              border: `0.5px solid ${fallbackColorForName(frame.appName)}80`,
              whiteSpace: 'nowrap',
            }}
          >
            <span
              className="st-legend-dot"
              style={{ background: fallbackColorForName(frame.appName), width: 6, height: 6 }}
            />
            <span>{frame.appName}</span>
          </span>
          <span className="cn-numeric" style={{ color: 'rgba(255,255,255,0.52)', fontSize: 12, whiteSpace: 'nowrap' }}>
            {formatDateTag(frame.tsMs, i18n.language)}
          </span>
          <span className="cn-truncate st-sensitive" style={{ color: 'rgba(255,255,255,0.62)', fontSize: 12 }}>
            {frame.subwindowName || frame.domain || ''}
          </span>
          <span className="cn-numeric" style={{ color: 'rgba(255,255,255,0.42)', fontSize: 11.5, whiteSpace: 'nowrap' }}>
            {index + 1}/{frames.length}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'nowrap' }}>
          {redactionCount > 0 && (
            <span
              className="st-stage-chip"
              style={{ background: 'rgba(52,199,89,0.2)', color: '#34c759' }}
            >
              <Shield size={12} />
              <span>{isZh ? `已涂黑${redactionCount}处敏感信息` : `${redactionCount} redacted`}</span>
            </span>
          )}

          {/* A2: 星标收藏（快捷键 S） */}
          <button
            type="button"
            className="st-pill-btn"
            aria-pressed={isStarred}
            style={{
              background: isStarred ? 'rgba(245, 180, 41, 0.22)' : 'rgba(255,255,255,0.1)',
              color: isStarred ? '#f5b429' : '#fff',
              borderColor: isStarred ? 'rgba(245, 180, 41, 0.45)' : 'transparent',
            }}
            title={isZh ? '标星收藏（快捷键 S · 维护时永久保留）' : 'Star frame (S)'}
            onClick={() => void handleToggleStar()}
          >
            <Star size={13} fill={isStarred ? 'currentColor' : 'none'} />
            <span>{isStarred ? (isZh ? '已收藏' : 'Starred') : isZh ? '收藏' : 'Star'}</span>
          </button>

          {/* A5: 生产力三件套（复制 OCR / 复制原图 / 一键记为便签） */}
          {hasOcr && (
            <button
              type="button"
              className="st-pill-btn"
              style={{ background: 'rgba(255,255,255,0.1)', color: '#fff', borderColor: 'transparent' }}
              title={isZh ? '复制画面识别出的全部 OCR 文字' : 'Copy recognized OCR text'}
              onClick={() => void handleCopyOcr()}
            >
              <FileText size={13} />
              <span>{isZh ? '复制文字' : 'Copy OCR'}</span>
            </button>
          )}

          <button
            type="button"
            className="st-pill-btn"
            disabled={copyImgBusy}
            style={{ background: 'rgba(255,255,255,0.1)', color: '#fff', borderColor: 'transparent' }}
            title={isZh ? '复制原图到系统剪贴板' : 'Copy original image to clipboard'}
            onClick={() => void handleCopyImage()}
          >
            <ImageIcon size={13} />
            <span>{isZh ? '复制原图' : 'Copy Image'}</span>
          </button>

          <button
            type="button"
            className="st-pill-btn"
            disabled={noteBusy}
            style={{
              background: 'rgba(240, 180, 41, 0.18)',
              color: '#ffd166',
              borderColor: 'rgba(240, 180, 41, 0.35)',
            }}
            title={isZh ? '将截帧原图与文字一键生成 ClipFlow 桌面便签' : 'Create a sticky note from this frame'}
            onClick={() => void handleToNote()}
          >
            <StickyNote size={13} />
            <span>{isZh ? '记为便签' : 'To Note'}</span>
          </button>

          {onAskFrame && (
            <button
              type="button"
              className="st-pill-btn"
              style={{
                background: 'linear-gradient(180deg, rgba(255, 206, 128, 0.28), rgba(245, 166, 35, 0.22))',
                color: '#ffe0a3',
                borderColor: 'rgba(255, 196, 107, 0.48)',
                fontWeight: 600,
              }}
              title={isZh ? '带着此刻画面上下文向 AI 助手提问' : 'Ask AI Assistant about this exact moment'}
              onClick={() => onAskFrame(frame)}
            >
              <Sparkles size={13} />
              <span>{isZh ? '问此瞬间' : 'Ask about this moment'}</span>
            </button>
          )}
          {frames.length > 1 && (
            <button
              type="button"
              className="st-icon-btn"
              aria-pressed={filmstripOpen}
              style={{
                color: '#fff',
                background: filmstripOpen ? 'rgba(255,255,255,0.2)' : 'rgba(255,255,255,0.08)',
              }}
              aria-label={isZh ? '显示或隐藏底部胶片条' : 'Toggle filmstrip'}
              title={isZh ? '显示/隐藏底部胶片条（快捷键 F）' : 'Toggle filmstrip scrubber (F)'}
              onClick={() => setFilmstripOpen((v) => !v)}
            >
              <Film size={14} />
            </button>
          )}
          <button
            type="button"
            className="st-icon-btn"
            aria-pressed={infoOpen}
            style={{ color: '#fff', background: infoOpen ? 'rgba(255,255,255,0.2)' : 'rgba(255,255,255,0.08)' }}
            aria-label={isZh ? '画面详情与 OCR' : 'Frame Inspector'}
            title={isZh ? '画面详情与 OCR（快捷键 I）' : 'Frame Inspector (I)'}
            onClick={() => setInfoOpen((v) => !v)}
          >
            <Info size={15} />
          </button>
          <button
            type="button"
            className="st-icon-btn"
            style={{ color: '#ff7a61', background: 'rgba(255,255,255,0.08)' }}
            aria-label={t('common.delete')}
            onClick={() => void handleDelete()}
          >
            <Trash2 size={14} />
          </button>
          <button
            type="button"
            className="st-icon-btn"
            style={{ color: '#fff', background: 'rgba(255,255,255,0.08)' }}
            aria-label={t('common.close')}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {/* 中间纯大图 + 可选右侧 i 抽屉 */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          alignItems: 'center',
          position: 'relative',
          padding: '0 18px 14px',
          gap: 14,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="st-icon-btn"
          disabled={index <= 0}
          aria-label={isZh ? '上一帧' : 'Previous frame'}
          style={{ color: '#fff', background: 'rgba(255,255,255,0.1)', width: 34, height: 34 }}
          onClick={() => setIndex((i) => Math.max(0, i - 1))}
        >
          <ChevronLeft size={18} />
        </button>

        <div
          style={{
            flex: 1,
            height: '100%',
            display: 'grid',
            placeItems: 'center',
            minWidth: 0,
          }}
        >
          {decodedUrl && (
            <img
              src={decodedUrl}
              alt={`${frame.appName} ${formatClockWithSecs(frame.tsMs)}`}
              fetchPriority="high"
              style={{
                maxWidth: '100%',
                maxHeight: '100%',
                objectFit: 'contain',
                borderRadius: 10,
                boxShadow: '0 18px 50px rgba(0,0,0,0.55)',
              }}
            />
          )}
        </div>

        <button
          type="button"
          className="st-icon-btn"
          disabled={index >= frames.length - 1}
          aria-label={isZh ? '下一帧' : 'Next frame'}
          style={{ color: '#fff', background: 'rgba(255,255,255,0.1)', width: 34, height: 34 }}
          onClick={() => setIndex((i) => Math.min(frames.length - 1, i + 1))}
        >
          <ChevronRight size={18} />
        </button>

        {infoOpen && (
          <aside
            style={{
              width: 300,
              flex: 'none',
              height: '100%',
              borderRadius: 14,
              background: 'rgba(28, 28, 32, 0.94)',
              border: '0.5px solid rgba(255,255,255,0.14)',
              padding: 16,
              overflowY: 'auto',
              overflowX: 'hidden',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
              fontSize: 12.5,
            }}
          >
            <strong style={{ fontSize: 13.5 }}>{isZh ? '画面详情' : 'Frame Inspector'}</strong>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, color: 'rgba(255,255,255,0.75)' }}>
              <div>
                <span style={{ color: 'rgba(255,255,255,0.45)' }}>{isZh ? '应用：' : 'App: '}</span>
                {frame.appName}
              </div>
              <div>
                <span style={{ color: 'rgba(255,255,255,0.45)' }}>{isZh ? '分辨率：' : 'Size: '}</span>
                <span className="cn-numeric">
                  {frame.width}×{frame.height} · {formatBytes(frame.bytes)}
                </span>
              </div>
              {frame.domain && (
                <div>
                  <span style={{ color: 'rgba(255,255,255,0.45)' }}>{isZh ? '域名：' : 'Domain: '}</span>
                  {frame.domain}
                </div>
              )}
              <div>
                <span style={{ color: 'rgba(255,255,255,0.45)' }}>{isZh ? '敲击节奏：' : 'KPM: '}</span>
                <span className="cn-numeric">{frame.kpm}</span>
              </div>
              <div>
                <span style={{ color: 'rgba(255,255,255,0.45)' }}>{isZh ? '收藏保护：' : 'Starred: '}</span>
                {isStarred ? (isZh ? '已收藏（永久保留）' : 'Starred (protected)') : isZh ? '未收藏' : 'No'}
              </div>
            </div>

            {hasOcr && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <span style={{ color: 'rgba(255,255,255,0.5)', fontSize: 11.5 }}>OCR</span>
                  <button
                    type="button"
                    className="st-dy-link-btn"
                    style={{ color: '#9cc2ff' }}
                    onClick={() => void handleCopyOcr()}
                  >
                    <Copy size={11} />
                    <span>{isZh ? '复制全部' : 'Copy all'}</span>
                  </button>
                </div>
                <div
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    background: 'rgba(255,255,255,0.06)',
                    lineHeight: 1.55,
                    fontSize: 12,
                    userSelect: 'text',
                    maxHeight: 280,
                    overflowY: 'auto',
                  }}
                >
                  {frame.ocrText}
                </div>
              </div>
            )}
          </aside>
        )}
      </div>

      {/* LUCI 底部缩略图胶片条 + 分段色块时间进度轨 */}
      {frames.length > 1 && filmstripOpen && (
        <div className="st-lb-scrubber" onClick={(e) => e.stopPropagation()}>
          <div className="st-lb-filmstrip">
            {filmWindow.items.map((item, offset) => {
              const absIdx = filmWindow.start + offset;
              const active = absIdx === index;
              const starred = starMap[item.id] ?? Boolean(item.starred);
              return (
                <button
                  key={item.id}
                  ref={active ? activeThumbRef : undefined}
                  type="button"
                  className={`st-lb-thumb${active ? ' is-active' : ''}`}
                  onClick={() => setIndex(absIdx)}
                  title={`${formatClockWithSecs(item.tsMs)} · ${item.appName}`}
                >
                  <span className="st-lb-thumb__img">
                    <img
                      src={assetUrl(item.relPath)}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      className="st-sensitive"
                    />
                    {starred && (
                      <span className="st-lb-thumb__star" aria-hidden="true">
                        <Star size={9} fill="currentColor" />
                      </span>
                    )}
                  </span>
                  <span className="st-lb-thumb__ts cn-numeric">{formatClock(item.tsMs)}</span>
                </button>
              );
            })}
          </div>

          <div
            className="st-lb-track"
            role="slider"
            aria-label={isZh ? '瞬间时间进度轨' : 'Moment scrubber'}
            aria-valuemin={1}
            aria-valuemax={frames.length}
            aria-valuenow={index + 1}
            aria-valuetext={`${formatClockWithSecs(frame.tsMs)} · ${frame.appName}`}
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Home') {
                e.preventDefault();
                setIndex(0);
              } else if (e.key === 'End') {
                e.preventDefault();
                setIndex(frames.length - 1);
              }
            }}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
              setIndex(Math.round(ratio * (frames.length - 1)));
            }}
          >
            <div className="st-lb-track__segs">
              {trackRuns.map((run) => (
                <span
                  key={run.key}
                  className="st-lb-track__seg"
                  style={{
                    flexGrow: run.count,
                    background: run.color,
                  }}
                  title={run.appName}
                />
              ))}
            </div>
            <span
              className="st-lb-track__pin"
              style={{
                left: `${(index / Math.max(1, frames.length - 1)) * 100}%`,
              }}
              aria-hidden="true"
            />
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
