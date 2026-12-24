// 截图详情工作台弹窗（参考 ScreenMemo 详情视图，遵循 ClipFlow 浅/深色系统视觉语言，去掉 AI 味装饰）：
// - 左画布：零闪烁 img.decode() 大图 + 左右圆钮翻帧 + 滚轮/双击缩放与限幅拖拽平移（− 100% + 适应）+ 按需展开的底部胶片条（F）
// - 右检查器：应用图标与标题 + 完整时间与「在时间线中定位」+ 2×2 中性动作网格（问 AI / 收藏 / 复制文字 / 打开所在文件夹）
//   + 「详情 | OCR 文本」双标签（支持帧内 OCR 关键词过滤高亮、逐行复制与防丢自动保存的单帧备注）+ 底部轻辅助行（复制原图 / 记为便签 / 删除）

import '../styles/frames-lightbox.css';
import '../styles/frames-lightbox-inspector.css';

import { useQueryClient } from '@tanstack/react-query';
import {
  Bot,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  LocateFixed,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Star,
  StickyNote,
  Trash2,
  X,
} from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import type { FluidPresenceState } from '@/lib/fluidSpring';
import { clipboard, screenRecord } from '@/lib/ipc';
import { useRecedeBackdrop } from '@/lib/motion';
import { assetUrl, srThumbUrl } from '@/lib/platform';
import { useSettings } from '@/lib/settings';
import type { SrFrameItem } from '@/lib/types';
import { confirmDialog, DropdownMenu, notify } from '@/ui/overlays';

import { buildOcrTrustBadge } from '../aiOcrModel';
import { fallbackColorForName, formatBytes, formatClock, formatClockWithSecs } from '../format';

function formatFullDateHeader(tsMs: number, lang: string): string {
  const d = new Date(tsMs);
  if (lang.startsWith('zh')) {
    const wk = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()] ?? '';
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${wk} · ${formatClockWithSecs(tsMs)}`;
  }
  const datePart = d.toLocaleDateString(lang, { year: 'numeric', month: 'short', day: 'numeric', weekday: 'short' });
  return `${datePart} · ${formatClockWithSecs(tsMs)}`;
}

function formatHourSlot(tsMs: number): string {
  const h = new Date(tsMs).getHours();
  return `${String(h).padStart(2, '0')}:00 – ${String((h + 1) % 24).padStart(2, '0')}:00`;
}

function formatExtLabel(relPath: string): string {
  const ext = relPath.split('.').pop()?.trim().toUpperCase();
  if (!ext || ext.length > 5) return 'IMG';
  return ext === 'JPG' ? 'JPEG' : ext;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function HighlightedOcrLines({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const re = new RegExp(`(${escapeRegExp(q)})`, 'gi');
  const parts = text.split(re);
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="st-lb-ocr-mark">
            {part}
          </mark>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}

export function FrameLightbox({
  frames,
  initialIndex,
  sessionKey = 0,
  privacyBlur = false,
  presenceState = 'open',
  onClose,
  onAskFrame,
  onLocateInTimeline,
  onDeleted,
  onStarChanged,
  onNoteChanged,
}: {
  frames: SrFrameItem[];
  initialIndex: number;
  sessionKey?: number;
  privacyBlur?: boolean;
  presenceState?: FluidPresenceState;
  onClose: () => void;
  onAskFrame?: (frame: SrFrameItem) => void;
  onLocateInTimeline?: (frame: SrFrameItem) => void;
  onDeleted?: (frameId: number) => void;
  onStarChanged?: (frameId: number, starred: boolean) => void;
  onNoteChanged?: (frameId: number, note: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const qc = useQueryClient();
  const settings = useSettings();
  const cloudOcrBlocked =
    Boolean(settings?.general?.offlineMode) ||
    !settings?.screenRecord?.allowCloudOcr ||
    (settings?.screenRecord?.ocrUpgradeMode ?? 'local_only') === 'local_only';

  const safeInit = Math.max(0, Math.min(frames.length - 1, initialIndex));
  const [index, setIndex] = useState(safeInit);
  const [rightTab, setRightTab] = useState<'details' | 'ocr'>(() =>
    (frames[safeInit]?.ocrText.trim().length ?? 0) > 0 ? 'ocr' : 'details',
  );
  const [filmstripOpen, setFilmstripOpen] = useState(false);
  const [decodedUrl, setDecodedUrl] = useState<string | null>(null);
  const [starMap, setStarMap] = useState<Record<number, boolean>>({});
  const [noteDraft, setNoteDraft] = useState(() => frames[safeInit]?.note ?? '');
  const [noteSavedHint, setNoteSavedHint] = useState(false);
  const [ocrQuery, setOcrQuery] = useState('');
  const [noteBusy, setNoteBusy] = useState(false);
  const [copyImgBusy, setCopyImgBusy] = useState(false);
  const [reocrBusy, setReocrBusy] = useState(false);
  const [ocrOverrides, setOcrOverrides] = useState<Record<number, SrFrameItem>>({});

  // 画布缩放与限幅拖拽平移（默认适应画布，50%–400%）
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);

  const activeThumbRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  // 防丢备注：实时保存最新未落盘草稿与按帧失败暂存表，保存失败翻帧或切回时绝不丢草稿（Important 5）
  const pendingNoteRef = useRef<{ frameId: number; draft: string; saved: string } | null>(null);
  const failedDraftsRef = useRef<Record<number, string>>({});
  const noteDebounceRef = useRef<number | null>(null);

  useRecedeBackdrop(presenceState !== 'closing');

  // 仅当打开新会话（sessionKey 变化）时跳转至初始索引；列表原地更新或重排时按变更前 currentFrameIdRef 定位，不跳帧（I9 / Suggestion 2）
  const prevSessionKeyRef = useRef(sessionKey);
  const currentFrameIdRef = useRef<number | null>(frames[safeInit]?.id ?? null);

  useEffect(() => {
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey;
      const clamped = Math.max(0, Math.min(frames.length - 1, initialIndex));
      currentFrameIdRef.current = frames[clamped]?.id ?? null;
      setIndex(clamped);
      return;
    }
    if (frames.length === 0) return;
    const curId = currentFrameIdRef.current;
    if (curId !== null) {
      const found = frames.findIndex((f) => f.id === curId);
      if (found >= 0) {
        setIndex((prev) => (prev === found ? prev : found));
        return;
      }
    }
    setIndex((prev) => {
      const clamped = Math.max(0, Math.min(frames.length - 1, prev));
      currentFrameIdRef.current = frames[clamped]?.id ?? null;
      return clamped;
    });
  }, [frames, initialIndex, sessionKey]);

  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      if (prev && prev.isConnected) prev.focus({ preventScroll: true });
    };
  }, []);

  const baseFrame = frames[index] ?? null;
  const frame = baseFrame ? (ocrOverrides[baseFrame.id] ?? baseFrame) : null;
  const rawUrl = assetUrl(frame?.relPath);
  const isStarred = frame ? (starMap[frame.id] ?? Boolean(frame.starred)) : false;
  const ocrText = frame?.ocrText.trim() ?? '';
  const hasOcr = ocrText.length > 0;
  const ocrTrust = useMemo(
    () =>
      frame
        ? buildOcrTrustBadge(
            {
              ocrText: frame.ocrText,
              ocrEngine: frame.ocrEngine,
              ocrConfidence: frame.ocrConfidence,
              ocrDegraded: frame.ocrDegraded,
            },
            isZh,
          )
        : null,
    [frame, isZh],
  );

  const handleReocr = useCallback(
    async (engineOverride?: string | null) => {
      if (!frame || reocrBusy) return;
      setReocrBusy(true);
      try {
        const res = await screenRecord.reocrFrame({
          frameId: frame.id,
          engineOverride: engineOverride ?? null,
        });
        setOcrOverrides((prev) => ({ ...prev, [frame.id]: res.frame }));
        setRightTab('ocr');
        void qc.invalidateQueries({ queryKey: ['sr-day-frames'] });
        void qc.invalidateQueries({ queryKey: ['sr-app-detail'] });
        if (res.degraded && res.fallbackReason) {
          notify.info(
            isZh
              ? `已降级由 ${res.engineLabel} 完成识别（${res.elapsedMs}ms）`
              : `Fallback OCR via ${res.engineLabel} (${res.elapsedMs}ms)`,
          );
        } else {
          notify.success(
            isZh
              ? `${res.engineLabel} 重新识别完成 · ${res.elapsedMs}ms`
              : `Re-OCR completed via ${res.engineLabel} (${res.elapsedMs}ms)`,
          );
        }
      } catch (err) {
        notify.error(err);
      } finally {
        setReocrBusy(false);
      }
    },
    [frame, isZh, qc, reocrBusy],
  );
  const ocrLines = useMemo(
    () => (hasOcr ? ocrText.split(/\r?\n/).filter((l) => l.trim().length > 0) : []),
    [hasOcr, ocrText],
  );
  const ocrMatchCount = useMemo(() => {
    const q = ocrQuery.trim().toLowerCase();
    if (!q || !hasOcr) return 0;
    let count = 0;
    let pos = 0;
    const hay = ocrText.toLowerCase();
    while ((pos = hay.indexOf(q, pos)) !== -1) {
      count += 1;
      pos += q.length;
    }
    return count;
  }, [hasOcr, ocrQuery, ocrText]);

  const flushPendingNote = useCallback(async (): Promise<boolean> => {
    if (noteDebounceRef.current !== null) {
      window.clearTimeout(noteDebounceRef.current);
      noteDebounceRef.current = null;
    }
    const pending = pendingNoteRef.current;
    if (!pending) return true;
    const targetFrameId = pending.frameId;
    const trimmed = pending.draft.trim();
    if (trimmed === pending.saved.trim()) {
      delete failedDraftsRef.current[targetFrameId];
      return true;
    }
    try {
      const ok = await screenRecord.updateFrameNote(targetFrameId, trimmed);
      if (!ok) {
        failedDraftsRef.current[targetFrameId] = pending.draft;
        notify.error(isZh ? '备注保存失败（已暂存草稿，请重试）' : 'Failed to save note (draft preserved)');
        return false;
      }
      delete failedDraftsRef.current[targetFrameId];
      if (pendingNoteRef.current?.frameId === targetFrameId) {
        pendingNoteRef.current.saved = trimmed;
      }
      onNoteChanged?.(targetFrameId, trimmed);
      if (
        pendingNoteRef.current?.frameId === targetFrameId &&
        pendingNoteRef.current.draft.trim() === trimmed
      ) {
        setNoteSavedHint(true);
        window.setTimeout(() => setNoteSavedHint(false), 1400);
      }
      return true;
    } catch (err) {
      failedDraftsRef.current[targetFrameId] = pending.draft;
      notify.error(err);
      return false;
    }
  }, [isZh, onNoteChanged]);

  // 组件卸载前冲刷可能尚未保存的备注
  useEffect(() => {
    return () => {
      if (noteDebounceRef.current !== null) {
        window.clearTimeout(noteDebounceRef.current);
      }
      const pending = pendingNoteRef.current;
      if (pending && pending.draft.trim() !== pending.saved.trim()) {
        const trimmed = pending.draft.trim();
        void screenRecord.updateFrameNote(pending.frameId, trimmed);
      }
    };
  }, []);

  const frameId = frame?.id ?? null;
  const latestFrameNoteRef = useRef(frame?.note ?? '');
  latestFrameNoteRef.current = frame?.note ?? '';

  // 仅在切换帧 ID 时重置缩放、平移、OCR 搜索与备注草稿；若有上次失败暂存的草稿则自动恢复（I10 / Important 5）
  useEffect(() => {
    const savedNote = latestFrameNoteRef.current;
    const restoredDraft = frameId !== null && failedDraftsRef.current[frameId] !== undefined
      ? failedDraftsRef.current[frameId]
      : savedNote;
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setOcrQuery('');
    setNoteDraft(restoredDraft);
    setNoteSavedHint(false);
    pendingNoteRef.current = frameId !== null ? { frameId, draft: restoredDraft, saved: savedNote } : null;
  }, [frameId]);

  const stepToIndex = useCallback(
    (nextIdx: number) => {
      void flushPendingNote().then((ok) => {
        if (!ok) return;
        const clamped = Math.max(0, Math.min(frames.length - 1, nextIdx));
        currentFrameIdRef.current = frames[clamped]?.id ?? null;
        setIndex(clamped);
      });
    },
    [flushPendingNote, frames],
  );

  const confirmLeaveWithNote = useCallback(
    async (action: () => void) => {
      const ok = await flushPendingNote();
      if (!ok) {
        const discard = await confirmDialog({
          title: isZh ? '备注尚未保存，确定离开？' : 'Note failed to save. Leave anyway?',
          body: isZh
            ? '当前截图备注保存失败。你可以取消留在当前页重试，或放弃未保存的改动继续离开。'
            : 'Saving the screenshot note failed. Cancel to stay and retry, or discard and leave.',
          confirmLabel: isZh ? '放弃并离开' : 'Discard & Leave',
          danger: true,
        });
        if (!discard) return;
        pendingNoteRef.current = null;
      }
      action();
    },
    [flushPendingNote, isZh],
  );

  const handleClose = useCallback(() => {
    void confirmLeaveWithNote(onClose);
  }, [confirmLeaveWithNote, onClose]);

  const handleNoteChange = (nextVal: string) => {
    setNoteDraft(nextVal);
    if (frame) {
      pendingNoteRef.current = {
        frameId: frame.id,
        draft: nextVal,
        saved: pendingNoteRef.current?.frameId === frame.id ? pendingNoteRef.current.saved : (frame.note ?? ''),
      };
    }
    if (noteDebounceRef.current !== null) {
      window.clearTimeout(noteDebounceRef.current);
    }
    noteDebounceRef.current = window.setTimeout(() => {
      void flushPendingNote();
    }, 450);
  };

  // 胶片条激活项居中滚动
  useEffect(() => {
    if (!filmstripOpen) return;
    activeThumbRef.current?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  }, [index, filmstripOpen]);

  // 超长帧列表取 60 帧窗口以维持 60fps
  const filmWindow = useMemo(() => {
    if (frames.length <= 60) return { start: 0, items: frames };
    const half = 30;
    let start = Math.max(0, index - half);
    if (start + 60 > frames.length) start = Math.max(0, frames.length - 60);
    return { start, items: frames.slice(start, start + 60) };
  }, [frames, index]);

  // 先 img.decode() 再切换展示地址，避免大图闪烁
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

  const clampPan = useCallback((x: number, y: number, z: number) => {
    if (z <= 1) return { x: 0, y: 0 };
    const rect = canvasRef.current?.getBoundingClientRect();
    const maxX = rect ? (rect.width * (z - 1)) * 0.55 + 80 : 360 * z;
    const maxY = rect ? (rect.height * (z - 1)) * 0.55 + 80 : 240 * z;
    return {
      x: Math.max(-maxX, Math.min(maxX, x)),
      y: Math.max(-maxY, Math.min(maxY, y)),
    };
  }, []);

  const applyZoom = useCallback(
    (next: number) => {
      const clamped = Math.max(0.5, Math.min(4, Math.round(next * 100) / 100));
      setZoom(clamped);
      setPan((cur) => clampPan(cur.x, cur.y, clamped));
    },
    [clampPan],
  );

  const handleToggleStar = useCallback(async () => {
    if (!frame) return;
    const next = !isStarred;
    setStarMap((prev) => ({ ...prev, [frame.id]: next }));
    try {
      await screenRecord.toggleFrameStar(frame.id, next);
      onStarChanged?.(frame.id, next);
      notify.success(next ? (isZh ? '已收藏' : 'Starred') : isZh ? '已取消收藏' : 'Unstarred');
    } catch (err) {
      setStarMap((prev) => ({ ...prev, [frame.id]: !next }));
      notify.error(err);
    }
  }, [frame, isStarred, isZh, onStarChanged]);

  const handleCopyOcr = useCallback(async () => {
    if (!hasOcr) return;
    try {
      await clipboard.copyText(ocrText);
      notify.success(isZh ? '已复制识别文字' : 'Text copied');
    } catch (err) {
      notify.error(err);
    }
  }, [hasOcr, ocrText, isZh]);

  const handleRevealFolder = useCallback(async () => {
    if (!frame) return;
    try {
      await screenRecord.revealFrameInFolder(frame.id);
    } catch (err) {
      notify.error(err);
    }
  }, [frame]);

  const handleCopyImage = useCallback(async () => {
    if (!frame || copyImgBusy) return;
    setCopyImgBusy(true);
    try {
      await screenRecord.copyFrameImage(frame.id);
      notify.success(isZh ? '已复制原图到剪贴板' : 'Image copied');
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
      notify.success(isZh ? '已保存为桌面便签' : 'Saved as sticky note');
    } catch (err) {
      notify.error(err);
    } finally {
      setNoteBusy(false);
    }
  }, [frame, isZh, noteBusy]);

  const handleDelete = useCallback(async () => {
    if (!frame) return;
    const confirmed = await confirmDialog({
      title: isZh ? '删除这张回溯截图？' : 'Delete this screenshot?',
      body: isZh
        ? '删除后会同步移除本地图片文件与全文索引，且无法恢复。'
        : 'This permanently removes the local image file and search index entry.',
      confirmLabel: isZh ? '确认删除' : 'Delete',
      danger: true,
    });
    if (!confirmed) return;
    try {
      const deleted = await screenRecord.deleteFrame(frame.id);
      if (!deleted) {
        notify.error(isZh ? '未找到或无法删除该截图' : 'Screenshot could not be deleted');
        return;
      }
      // 仅在确认删除成功后才清空该帧待保存草稿（Important 5）
      pendingNoteRef.current = null;
      delete failedDraftsRef.current[frame.id];
      const remaining = frames.filter((f) => f.id !== frame.id);
      onDeleted?.(frame.id);
      if (remaining.length === 0) {
        currentFrameIdRef.current = null;
        onClose();
      } else {
        const nextIdx = Math.min(index, remaining.length - 1);
        currentFrameIdRef.current = remaining[nextIdx]?.id ?? null;
        setIndex(nextIdx);
      }
    } catch (err) {
      notify.error(err);
    }
  }, [frame, frames, index, isZh, onClose, onDeleted]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      const inEditable = Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'));
      if (e.key === 'Escape') {
        // 若上层还有确认弹窗或下拉菜单，先让顶层关闭，不误关 Lightbox（I13）
        const dialogs = document.querySelectorAll('[role="dialog"]');
        const topDialog = dialogs.length > 0 ? dialogs[dialogs.length - 1] : null;
        if (
          (topDialog && topDialog !== dialogRef.current) ||
          document.querySelector('[data-radix-popper-content-wrapper]')
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        handleClose();
        return;
      }
      if (inEditable) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        stepToIndex(index - 1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        stepToIndex(index + 1);
      } else if (e.key.toLowerCase() === 'f' && frames.length > 1) {
        setFilmstripOpen((v) => !v);
      } else if (e.key.toLowerCase() === 's') {
        e.preventDefault();
        void handleToggleStar();
      } else if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        applyZoom(zoom + 0.25);
      } else if (e.key === '-') {
        e.preventDefault();
        applyZoom(zoom - 0.25);
      } else if (e.key === '0') {
        e.preventDefault();
        applyZoom(1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [applyZoom, frames.length, handleClose, handleToggleStar, index, stepToIndex, zoom]);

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

  const iconSrc = assetUrl(frame.appIcon);

  return createPortal(
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="st-lightbox st-lb-backdrop"
      data-privacy-blur={privacyBlur ? 'true' : 'false'}
      data-state={presenceState}
      role="dialog"
      aria-modal="true"
      aria-label={isZh ? `${frame.appName} 截图详情` : `${frame.appName} screenshot detail`}
      onClick={handleClose}
    >
      <div className="st-lb-dialog" onClick={(e) => e.stopPropagation()}>
        {/* 左侧主画布区 */}
        <div className="st-lb-stage">
          <div
            ref={canvasRef}
            className={`st-lb-canvas${zoom > 1 ? ' is-pannable' : ''}${dragging ? ' is-dragging' : ''}`}
            onWheel={(e) => {
              if (e.ctrlKey || zoom > 1) {
                e.preventDefault();
                applyZoom(zoom + (e.deltaY < 0 ? 0.2 : -0.2));
              }
            }}
            onDoubleClick={() => applyZoom(zoom > 1.1 ? 1 : 2)}
            onMouseDown={(e) => {
              if (zoom <= 1) return;
              e.preventDefault();
              dragRef.current = { startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y };
              setDragging(true);
            }}
            onMouseMove={(e) => {
              if (!dragRef.current) return;
              setPan(
                clampPan(
                  dragRef.current.origX + (e.clientX - dragRef.current.startX),
                  dragRef.current.origY + (e.clientY - dragRef.current.startY),
                  zoom,
                ),
              );
            }}
            onMouseUp={() => {
              dragRef.current = null;
              setDragging(false);
            }}
            onMouseLeave={() => {
              dragRef.current = null;
              setDragging(false);
            }}
          >
            {frames.length > 1 && (
              <button
                type="button"
                className="st-lb-nav is-prev"
                disabled={index <= 0}
                title={isZh ? '上一张（←）' : 'Previous (←)'}
                aria-label={isZh ? '上一张' : 'Previous'}
                onClick={(e) => {
                  e.stopPropagation();
                  stepToIndex(index - 1);
                }}
              >
                <ChevronLeft size={17} />
              </button>
            )}

            {decodedUrl && (
              <img
                src={decodedUrl}
                alt={`${frame.appName} ${formatClockWithSecs(frame.tsMs)}`}
                fetchPriority="high"
                draggable={false}
                className="st-lb-img st-sensitive"
                style={{
                  transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                }}
              />
            )}

            {frames.length > 1 && (
              <button
                type="button"
                className="st-lb-nav is-next"
                disabled={index >= frames.length - 1}
                title={isZh ? '下一张（→）' : 'Next (→)'}
                aria-label={isZh ? '下一张' : 'Next'}
                onClick={(e) => {
                  e.stopPropagation();
                  stepToIndex(index + 1);
                }}
              >
                <ChevronRight size={17} />
              </button>
            )}
          </div>

          {/* 按需展开的底部胶片条（默认收起保持画布干净，按 F 或点图标切换） */}
          {frames.length > 1 && filmstripOpen && (
            <div className="st-lb-scrubber">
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
                      onClick={() => stepToIndex(absIdx)}
                      title={`${formatClockWithSecs(item.tsMs)} · ${item.appName}`}
                    >
                      <span className="st-lb-thumb__img">
                        <img
                          src={srThumbUrl(item.id, item.fileRev, item.relPath)}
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
            </div>
          )}

          {/* 画布底栏：左侧序号/时段/应用，右侧缩放控制与胶片开关 */}
          <footer className="st-lb-foot">
            <div className="st-lb-foot__left cn-numeric">
              <span className="st-lb-foot__idx">
                {index + 1}/{frames.length}
              </span>
              <span className="st-lb-foot__dot">·</span>
              <span>{formatHourSlot(frame.tsMs)}</span>
              <span className="st-lb-foot__dot">·</span>
              <span className="cn-truncate st-sensitive" style={{ maxWidth: 180 }}>
                {frame.appName}
              </span>
              {redactionCount > 0 && (
                <span className="st-lb-foot__redact">
                  <Shield size={11} />
                  <span>{isZh ? `已遮挡 ${redactionCount} 处` : `${redactionCount} masked`}</span>
                </span>
              )}
            </div>

            <div className="st-lb-foot__right">
              {frames.length > 1 && (
                <button
                  type="button"
                  className={`st-lb-zoom-btn${filmstripOpen ? ' is-on' : ''}`}
                  aria-pressed={filmstripOpen}
                  title={isZh ? '展开或收起底部缩略图条（F）' : 'Toggle filmstrip (F)'}
                  onClick={() => setFilmstripOpen((v) => !v)}
                >
                  <Film size={13} />
                </button>
              )}
              <div className="st-lb-zoom-grp">
                <button
                  type="button"
                  className="st-lb-zoom-btn"
                  disabled={zoom <= 0.5}
                  title={isZh ? '缩小（−）' : 'Zoom out (-)'}
                  aria-label={isZh ? '缩小' : 'Zoom out'}
                  onClick={() => applyZoom(zoom - 0.25)}
                >
                  <Minus size={13} />
                </button>
                <button
                  type="button"
                  className="st-lb-zoom-val cn-numeric"
                  title={isZh ? '点击恢复 100%（0）' : 'Reset to 100% (0)'}
                  onClick={() => applyZoom(1)}
                >
                  {Math.round(zoom * 100)}%
                </button>
                <button
                  type="button"
                  className="st-lb-zoom-btn"
                  disabled={zoom >= 4}
                  title={isZh ? '放大（+）' : 'Zoom in (+)'}
                  aria-label={isZh ? '放大' : 'Zoom in'}
                  onClick={() => applyZoom(zoom + 0.25)}
                >
                  <Plus size={13} />
                </button>
              </div>
              <button
                type="button"
                className="st-lb-fit-btn"
                onClick={() => applyZoom(1)}
                title={isZh ? '适应画布（0 · 双击画面也可切换放大）' : 'Fit to view (0)'}
              >
                <Maximize2 size={12} />
                <span>{isZh ? '适应' : 'Fit'}</span>
              </button>
            </div>
          </footer>
        </div>

        {/* 右侧固定信息检查器（328px） */}
        <aside className="st-lb-inspector">
          {/* 头部：应用图标 + 应用名 + 窗口标题 + 关闭 */}
          <header className="st-lb-insp-head">
            <span
              className="st-lb-app-ico"
              style={{
                background: iconSrc ? 'transparent' : frame.appColor || fallbackColorForName(frame.appName),
              }}
            >
              {iconSrc ? <img src={iconSrc} alt="" decoding="async" /> : frame.appName.slice(0, 1).toUpperCase()}
            </span>
            <div className="st-lb-app-txt">
              <strong className="cn-truncate st-sensitive">{frame.appName}</strong>
              <span className="cn-truncate st-sensitive" title={frame.subwindowName || frame.domain || ''}>
                {frame.subwindowName || frame.domain || frame.exeKey}
              </span>
            </div>
            <button
              type="button"
              className="st-icon-btn"
              style={{ width: 28, height: 28, flex: 'none' }}
              aria-label={t('common.close')}
              onClick={handleClose}
            >
              <X size={15} />
            </button>
          </header>

          {/* 时间与时间线定位 */}
          <div className="st-lb-insp-meta">
            <div className="st-lb-meta-row cn-numeric">
              <Clock size={13} />
              <span>{formatFullDateHeader(frame.tsMs, i18n.language)}</span>
            </div>
            {onLocateInTimeline && (
              <button
                type="button"
                className="st-lb-locate-btn"
                onClick={() => {
                  void confirmLeaveWithNote(() => onLocateInTimeline(frame));
                }}
              >
                <LocateFixed size={13} />
                <span>{isZh ? '在时间线中定位' : 'Locate in timeline'}</span>
              </button>
            )}
          </div>

          {/* 2×2 整齐操作网格（统一系统控件样式） */}
          <div className="st-lb-actions-grid">
            {onAskFrame && (
              <button
                type="button"
                className="st-lb-act-btn"
                onClick={() => {
                  void confirmLeaveWithNote(() => onAskFrame(frame));
                }}
              >
                <Bot size={14} />
                <span>{isZh ? '问 AI' : 'Ask AI'}</span>
              </button>
            )}
            <button
              type="button"
              className={`st-lb-act-btn${isStarred ? ' is-starred' : ''}`}
              aria-pressed={isStarred}
              title={isZh ? '收藏（快捷键 S）' : 'Star (S)'}
              onClick={() => void handleToggleStar()}
            >
              <Star size={14} fill={isStarred ? 'currentColor' : 'none'} />
              <span>{isStarred ? (isZh ? '已收藏' : 'Starred') : isZh ? '收藏' : 'Star'}</span>
            </button>
            <button
              type="button"
              className="st-lb-act-btn"
              disabled={!hasOcr}
              onClick={() => void handleCopyOcr()}
            >
              <Copy size={14} />
              <span>{isZh ? '复制文字' : 'Copy text'}</span>
            </button>
            <button
              type="button"
              className="st-lb-act-btn"
              onClick={() => void handleRevealFolder()}
            >
              <FolderOpen size={14} />
              <span>{isZh ? '打开所在文件夹' : 'Show in folder'}</span>
            </button>
          </div>

          {/* 详情 | OCR 文本 双分段 */}
          <div className="st-lb-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={rightTab === 'details'}
              className={`st-lb-tab${rightTab === 'details' ? ' is-on' : ''}`}
              onClick={() => setRightTab('details')}
            >
              {isZh ? '详情' : 'Details'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={rightTab === 'ocr'}
              className={`st-lb-tab${rightTab === 'ocr' ? ' is-on' : ''}`}
              onClick={() => setRightTab('ocr')}
            >
              {isZh ? 'OCR 文本' : 'OCR Text'}
            </button>
          </div>

          {/* 标签页正文 */}
          <div className="st-lb-tab-body">
            {rightTab === 'ocr' ? (
              <div className="st-lb-ocr-pane">
                {ocrLines.length >= 6 && (
                  <div className="st-lb-ocr-search">
                    <Search size={12} />
                    <input
                      type="text"
                      value={ocrQuery}
                      placeholder={isZh ? '在当前帧文字中查找…' : 'Find in frame text…'}
                      aria-label={isZh ? '在当前帧文字中查找' : 'Find in frame text'}
                      onChange={(e) => setOcrQuery(e.target.value)}
                    />
                    {ocrQuery.trim() && (
                      <>
                        <span className="st-lb-ocr-search__cnt cn-numeric">{ocrMatchCount}</span>
                        <button
                          type="button"
                          className="st-lb-ocr-search__clr"
                          aria-label={isZh ? '清空' : 'Clear'}
                          onClick={() => setOcrQuery('')}
                        >
                          <X size={11} />
                        </button>
                      </>
                    )}
                  </div>
                )}
                {hasOcr ? (
                  <pre className="st-lb-ocr-text st-sensitive">
                    <HighlightedOcrLines text={ocrText} query={ocrQuery} />
                  </pre>
                ) : (
                  <div className="st-lb-ocr-empty">
                    {isZh ? '这张截图未识别到文字内容' : 'No text recognized in this frame'}
                  </div>
                )}
                <div className="st-lb-ocr-foot">
                  <div className="st-lb-ocr-trust-row">
                    {ocrTrust && (
                      <span
                        className={`st-lb-trust-pill is-${ocrTrust.level}`}
                        title={
                          ocrTrust.degraded
                            ? isZh
                              ? '首选引擎当时不可用，本次结果由后备引擎产出；点击右侧可用高精度模型重识别'
                              : 'Produced by fallback engine; click Re-OCR to upgrade'
                            : ocrTrust.summary
                        }
                      >
                        <i aria-hidden="true" />
                        <span className="cn-numeric">{ocrTrust.summary}</span>
                      </span>
                    )}
                    <div className="st-lb-reocr-group">
                      <button
                        type="button"
                        className="st-lb-reocr-btn"
                        disabled={reocrBusy}
                        onClick={() => void handleReocr(null)}
                        title={isZh ? '按当前首选高精度引擎重新识别此帧' : 'Re-run OCR with primary engine'}
                      >
                        {reocrBusy ? <Loader2 size={11} className="st-dy-spin" /> : <RefreshCw size={11} />}
                        <span>{reocrBusy ? (isZh ? '识别中…' : 'Running…') : isZh ? '重新识别' : 'Re-OCR'}</span>
                      </button>
                      <DropdownMenu
                        align="end"
                        items={[
                          ...(!cloudOcrBlocked
                            ? [
                                {
                                  label: isZh ? '用硅基流动大模型 OCR（高可信）' : 'SiliconFlow LLM OCR',
                                  onSelect: () => void handleReocr('siliconflow'),
                                },
                                {
                                  label: isZh ? '用自定义视觉模型 OCR' : 'Custom Vision OCR',
                                  onSelect: () => void handleReocr('custom_vlm'),
                                },
                                { separator: true as const },
                              ]
                            : []),
                          { label: 'PaddleOCR', onSelect: () => void handleReocr('paddle') },
                          { label: 'RapidOCR', onSelect: () => void handleReocr('rapid') },
                          {
                            label: isZh ? '系统自带 OCR' : 'System OCR',
                            onSelect: () => void handleReocr('system'),
                          },
                        ]}
                      >
                        <button
                          type="button"
                          className="st-lb-reocr-more"
                          disabled={reocrBusy}
                          aria-label={isZh ? '切换引擎重新识别' : 'Choose OCR engine'}
                        >
                          ▾
                        </button>
                      </DropdownMenu>
                    </div>
                  </div>
                  <div className="st-lb-ocr-foot-sub cn-numeric">
                    {hasOcr
                      ? isZh
                        ? `${ocrLines.length} 行 · 已建立全文索引`
                        : `${ocrLines.length} lines · Full-text indexed`
                      : isZh
                        ? '0 行'
                        : '0 lines'}
                  </div>
                </div>
              </div>
            ) : (
              <div className="st-lb-details-pane">
                <dl className="st-lb-kv">
                  <div>
                    <dt>{isZh ? '尺寸与体积' : 'Size'}</dt>
                    <dd className="cn-numeric">
                      {frame.width} × {frame.height} · {formatBytes(frame.bytes)}
                    </dd>
                  </div>
                  <div>
                    <dt>{isZh ? '文件格式' : 'Format'}</dt>
                    <dd className="cn-numeric">{formatExtLabel(frame.relPath)}</dd>
                  </div>
                  {ocrTrust && (
                    <div>
                      <dt>{isZh ? '文字识别' : 'OCR'}</dt>
                      <dd className="cn-numeric">{ocrTrust.summary}</dd>
                    </div>
                  )}
                  {frame.domain && (
                    <div>
                      <dt>{isZh ? '网站域名' : 'Domain'}</dt>
                      <dd className="cn-truncate st-sensitive">{frame.domain}</dd>
                    </div>
                  )}
                  <div>
                    <dt>{isZh ? '收藏保护' : 'Protection'}</dt>
                    <dd>{isStarred ? (isZh ? '已收藏（维护时不删除）' : 'Starred (protected)') : isZh ? '未收藏' : 'None'}</dd>
                  </div>
                  {redactionCount > 0 && (
                    <div>
                      <dt>{isZh ? '敏感遮挡' : 'Redaction'}</dt>
                      <dd>{isZh ? `已遮挡 ${redactionCount} 处区域` : `${redactionCount} masked`}</dd>
                    </div>
                  )}
                </dl>

                {/* 单帧个人备注（防抖自动保存 + 切帧/关闭自动冲刷，与时间线「有备注」实时同步） */}
                <div className="st-lb-note-box">
                  <div className="st-lb-note-box__head">
                    <label htmlFor={`st-lb-note-${frame.id}`}>{isZh ? '备注' : 'Note'}</label>
                    {noteSavedHint && (
                      <span className="st-lb-note-box__saved">{isZh ? '已保存' : 'Saved'}</span>
                    )}
                  </div>
                  <textarea
                    id={`st-lb-note-${frame.id}`}
                    className="st-lb-note-input"
                    rows={3}
                    value={noteDraft}
                    placeholder={
                      isZh
                        ? '写一句备注，之后可在时间线「有备注」中快速找到…'
                        : 'Add a note for this screenshot…'
                    }
                    onChange={(e) => handleNoteChange(e.target.value)}
                    onBlur={() => void flushPendingNote()}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                        e.preventDefault();
                        void flushPendingNote();
                      }
                    }}
                  />
                </div>
              </div>
            )}
          </div>

          {/* 底部轻辅助操作行（保留复制原图、记为便签、删除） */}
          <footer className="st-lb-insp-foot">
            <button
              type="button"
              className="st-lb-foot-link"
              disabled={copyImgBusy}
              onClick={() => void handleCopyImage()}
            >
              <ImageIcon size={13} />
              <span>{isZh ? '复制原图' : 'Copy image'}</span>
            </button>
            <button
              type="button"
              className="st-lb-foot-link"
              disabled={noteBusy}
              onClick={() => void handleToNote()}
            >
              <StickyNote size={13} />
              <span>{isZh ? '记为便签' : 'To note'}</span>
            </button>
            <button
              type="button"
              className="st-lb-foot-link is-danger"
              style={{ marginLeft: 'auto' }}
              onClick={() => void handleDelete()}
            >
              <Trash2 size={13} />
              <span>{t('common.delete')}</span>
            </button>
          </footer>
        </aside>
      </div>
    </div>,
    document.body,
  );
}
