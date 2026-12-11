// 灵动岛扩展小组件：
// - ShelfPanel：2×2 呼吸感剪贴板卡片 + 三槽语境化拖放工作台（暂存 / 识字贴图 / 问 AI）+ 文件一键打包 ZIP / 定位 / 贴图 / 识字
// - SystemPanel：3 宫格系统 Bento 指标（CPU 环+折线、内存、电量/时长）+ 实时上下行网速 + 一键闭麦 + 防息屏咖啡杯 + 主音量滑块

import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  Battery,
  BatteryCharging,
  Check,
  Clock3,
  Coffee,
  Copy,
  Cpu,
  Crop,
  File,
  FileText,
  Folder,
  FolderOpen,
  KeyRound,
  Languages,
  Link2,
  MemoryStick,
  Mic,
  MicOff,
  Package,
  Pin,
  ScanText,
  Sparkles,
  StickyNote,
  Trash2,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { memo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { assetUrl } from '@/lib/platform';
import type { CaptureIntent, ClipItem, IslandSystemSnapshot } from '@/lib/types';

import { formatMemGb, formatNetSpeed, formatUptime, ISLAND_COLORS } from './islandData';

/* ───────────────────────── 随手剪贴板 + 文件工作台 + 三槽拖放 ───────────────────────── */

export interface ShelfFileItem {
  path: string;
  name: string;
  ext: string;
  isImage: boolean;
}

export type DropZoneKind = 'stage' | 'ocr' | 'ask';

function formatClipHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export const ShelfPanel = memo(function ShelfPanel({
  clips,
  files,
  dragOver,
  dropZone = 'stage',
  onCopyClip,
  onPinClip,
  onCopyFiles,
  onZipFiles,
  onRevealFile,
  onPinFile,
  onOcrFile,
  onRemoveFile,
  onClearFiles,
  onCapture,
  onQuickNote,
}: {
  clips: ClipItem[];
  files: ShelfFileItem[];
  dragOver: boolean;
  dropZone?: DropZoneKind;
  onCopyClip: (id: number) => void;
  onPinClip: (id: number) => void;
  onCopyFiles: (paths: string[]) => void;
  onZipFiles?: (paths: string[]) => Promise<void> | void;
  onRevealFile?: (path: string) => void;
  onPinFile?: (path: string) => void;
  onOcrFile?: (path: string) => void;
  onRemoveFile: (path: string) => void;
  onClearFiles: () => void;
  onCapture: (intent: CaptureIntent) => void;
  onQuickNote: () => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<'clips' | 'files'>('clips');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [zipping, setZipping] = useState(false);
  const timerRef = useRef<number | null>(null);

  const effectiveTab = dragOver ? 'files' : tab;

  const flashCopy = (key: string) => {
    setCopiedKey(key);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setCopiedKey(null);
    }, 1200);
  };

  const handleZip = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!onZipFiles || files.length === 0 || zipping) return;
    setZipping(true);
    try {
      await onZipFiles(files.map((f) => f.path));
      flashCopy('zip-files');
    } finally {
      setZipping(false);
    }
  };

  return (
    <div className="isl-shelf">
      <div className="isl-shelf__bar">
        <div className="isl-shelf__tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === 'clips'}
            className={effectiveTab === 'clips' ? 'is-active' : ''}
            onClick={(e) => {
              e.stopPropagation();
              setTab('clips');
            }}
          >
            {t('island.shelfTabClips')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === 'files'}
            className={effectiveTab === 'files' ? 'is-active' : ''}
            onClick={(e) => {
              e.stopPropagation();
              setTab('files');
            }}
          >
            {t('island.shelfTabFiles')}
            {files.length > 0 && <em className="cn-numeric">{files.length}</em>}
          </button>
        </div>

        {effectiveTab === 'files' && files.length > 0 && !dragOver && (
          <div className="isl-shelf__file-acts">
            {onZipFiles && (
              <button
                type="button"
                className={`isl-shelf__mini${copiedKey === 'zip-files' ? ' is-done' : ''}`}
                disabled={zipping}
                onClick={(e) => void handleZip(e)}
                title={t('island.shelfZipHint')}
              >
                {copiedKey === 'zip-files' ? (
                  <Check size={10} strokeWidth={2.8} />
                ) : (
                  <Package size={10} strokeWidth={2.2} />
                )}
                <span>{copiedKey === 'zip-files' ? t('island.shelfZipped') : t('island.shelfZip')}</span>
              </button>
            )}
            <button
              type="button"
              className="isl-shelf__mini"
              onClick={(e) => {
                e.stopPropagation();
                onCopyFiles(files.map((f) => f.path));
                flashCopy('all-files');
              }}
            >
              {copiedKey === 'all-files' ? <Check size={10} strokeWidth={2.8} /> : <Copy size={10} strokeWidth={2.2} />}
              <span>{copiedKey === 'all-files' ? t('island.copied') : t('island.shelfCopyAll')}</span>
            </button>
            <button
              type="button"
              className="isl-shelf__mini is-danger"
              aria-label={t('island.shelfClear')}
              onClick={(e) => {
                e.stopPropagation();
                onClearFiles();
              }}
            >
              <Trash2 size={10} strokeWidth={2.2} />
            </button>
          </div>
        )}
      </div>

      {effectiveTab === 'files' ? (
        <div className={`isl-shelf__drop${dragOver ? ' is-over' : ''}${files.length > 0 ? ' has-files' : ''}`}>
          {dragOver ? (
            /* 包 C：三槽语境化拖放裂变（左暂存 · 中识字贴图 · 右问 AI） */
            <div className="isl-drop3" role="status">
              <div className={`isl-drop3__slot isl-drop3__slot--stage${dropZone === 'stage' ? ' is-hot' : ''}`}>
                <span className="isl-drop3__ico">
                  <ArrowDownToLine size={16} strokeWidth={2.2} />
                </span>
                <strong>{t('island.dropStage')}</strong>
                <span>{t('island.dropStageSub')}</span>
              </div>
              <div className={`isl-drop3__slot isl-drop3__slot--ocr${dropZone === 'ocr' ? ' is-hot' : ''}`}>
                <span className="isl-drop3__ico">
                  <ScanText size={16} strokeWidth={2.2} />
                </span>
                <strong>{t('island.dropOcr')}</strong>
                <span>{t('island.dropOcrSub')}</span>
              </div>
              <div className={`isl-drop3__slot isl-drop3__slot--ask${dropZone === 'ask' ? ' is-hot' : ''}`}>
                <span className="isl-drop3__ico">
                  <Sparkles size={16} strokeWidth={2.2} />
                </span>
                <strong>{t('island.dropAsk')}</strong>
                <span>{t('island.dropAskSub')}</span>
              </div>
            </div>
          ) : files.length === 0 ? (
            <div className="isl-shelf__drop-zone">
              <span className="isl-shelf__drop-arrow">
                <ArrowDownToLine size={16} strokeWidth={2.1} />
              </span>
              <span className="isl-shelf__drop-title">{t('island.shelfDropHint')}</span>
              <span className="isl-shelf__drop-sub">{t('island.shelfDropSub')}</span>
            </div>
          ) : (
            <div className="isl-shelf__files">
              {files.map((f) => {
                const isCopied = copiedKey === f.path;
                return (
                  <motion.div
                    key={f.path}
                    className="isl-shelf__fcard"
                    initial={{ opacity: 0, y: -16, scale: 0.82 }}
                    animate={{
                      opacity: 1,
                      y: 0,
                      scale: 1,
                      transition: { duration: 0.42, ease: [0.34, 1.48, 0.5, 1] },
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCopyFiles([f.path]);
                      flashCopy(f.path);
                    }}
                    title={f.path}
                  >
                    <button
                      type="button"
                      className="isl-shelf__fdel"
                      aria-label={t('island.close')}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemoveFile(f.path);
                      }}
                    >
                      <X size={9} strokeWidth={2.6} />
                    </button>

                    <span className="isl-shelf__fthumb">
                      {f.isImage ? (
                        <img src={assetUrl(f.path)} alt="" draggable={false} decoding="async" />
                      ) : (
                        <>
                          <File size={17} strokeWidth={1.8} />
                          {f.ext && <b>{f.ext}</b>}
                        </>
                      )}
                    </span>

                    <span className="isl-shelf__fname">{f.name}</span>

                    {/* 悬停文件工作台微操作条 */}
                    <span className="isl-shelf__facts">
                      {f.isImage && onPinFile && (
                        <button
                          type="button"
                          title={t('island.pinToScreen')}
                          aria-label={t('island.pinToScreen')}
                          onClick={(e) => {
                            e.stopPropagation();
                            onPinFile(f.path);
                          }}
                        >
                          <Pin size={10} strokeWidth={2.3} />
                        </button>
                      )}
                      {f.isImage && onOcrFile && (
                        <button
                          type="button"
                          title={t('island.actOcr')}
                          aria-label={t('island.actOcr')}
                          onClick={(e) => {
                            e.stopPropagation();
                            onOcrFile(f.path);
                          }}
                        >
                          <ScanText size={10} strokeWidth={2.3} />
                        </button>
                      )}
                      {onRevealFile && (
                        <button
                          type="button"
                          title={t('island.shelfReveal')}
                          aria-label={t('island.shelfReveal')}
                          onClick={(e) => {
                            e.stopPropagation();
                            onRevealFile(f.path);
                          }}
                        >
                          <FolderOpen size={10} strokeWidth={2.2} />
                        </button>
                      )}
                    </span>

                    <AnimatePresence>
                      {isCopied && (
                        <motion.span
                          className="isl-shelf__copied-mask"
                          initial={{ opacity: 0, scale: 0.85 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={{ opacity: 0, scale: 0.9 }}
                          transition={{ duration: 0.16 }}
                        >
                          <Check size={14} strokeWidth={2.8} />
                        </motion.span>
                      )}
                    </AnimatePresence>
                  </motion.div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        /* 2×2 呼吸感剪贴板卡片矩阵 */
        <div className="isl-shelf__clips">
          {clips.length === 0 ? (
            <div className="isl-shelf__empty">{t('island.shelfEmpty')}</div>
          ) : (
            clips.slice(0, 4).map((item) => {
              const imgSrc = item.type === 'image' ? assetUrl(item.thumbPath ?? item.filePath) : null;
              const isColor = item.type === 'color';
              const isOtp = item.type === 'otp';
              const text = (item.preview ?? '').replace(/\s+/g, ' ').trim();
              const isCopied = copiedKey === `clip-${item.id}`;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`isl-shelf__card${imgSrc ? ' is-image' : ''}${isOtp ? ' is-otp' : ''}${isCopied ? ' is-copied' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCopyClip(item.id);
                    flashCopy(`clip-${item.id}`);
                  }}
                  title={text || item.sourceApp || t('island.copied')}
                >
                  {imgSrc ? (
                    <>
                      <img className="isl-shelf__img" src={imgSrc} alt="" draggable={false} decoding="async" />
                      <span
                        role="button"
                        tabIndex={0}
                        className="isl-shelf__pin"
                        title={t('island.pinToScreen')}
                        aria-label={t('island.pinToScreen')}
                        onClick={(e) => {
                          e.stopPropagation();
                          onPinClip(item.id);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            e.stopPropagation();
                            onPinClip(item.id);
                          }
                        }}
                      >
                        <Pin size={11} strokeWidth={2.3} />
                      </span>
                    </>
                  ) : isColor ? (
                    <div className="isl-shelf__color-body">
                      <span className="isl-shelf__swatch" style={{ background: text || '#fff' }} />
                      <div className="isl-shelf__color-meta">
                        <span className="isl-shelf__code cn-numeric">{text}</span>
                        {item.sourceApp && <em>{item.sourceApp}</em>}
                      </div>
                    </div>
                  ) : isOtp ? (
                    <div className="isl-shelf__text-body">
                      <span className="isl-shelf__head is-otp">
                        <KeyRound size={11} strokeWidth={2.3} />
                        <em>{item.sourceApp || t('island.otpLabel')}</em>
                      </span>
                      <span className="isl-shelf__otp-digits cn-numeric">{text}</span>
                    </div>
                  ) : (
                    <div className="isl-shelf__text-body">
                      <span className="isl-shelf__head">
                        {item.type === 'link' ? (
                          <Link2 size={10} strokeWidth={2.2} />
                        ) : item.type === 'files' ? (
                          <Folder size={10} strokeWidth={2.2} />
                        ) : (
                          <FileText size={10} strokeWidth={2.2} />
                        )}
                        <em>
                          {item.type === 'link' ? formatClipHost(text) : item.sourceApp || t('island.shelfClip')}
                        </em>
                      </span>
                      <span className="isl-shelf__snippet">
                        {item.type === 'files'
                          ? t('island.copiedFiles', { count: item.files.length || 1 })
                          : text || t('island.shelfClip')}
                      </span>
                    </div>
                  )}

                  <AnimatePresence>
                    {isCopied && (
                      <motion.span
                        className="isl-shelf__copied-mask"
                        initial={{ opacity: 0, scale: 0.85 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, scale: 0.9 }}
                        transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                      >
                        <Check size={14} strokeWidth={2.8} />
                      </motion.span>
                    )}
                  </AnimatePresence>
                </button>
              );
            })
          )}
        </div>
      )}

      <div className="isl-shelf__actions">
        <button
          type="button"
          className="isl-shelf__act"
          onClick={(e) => {
            e.stopPropagation();
            onCapture('normal');
          }}
        >
          <Crop size={12} strokeWidth={2.1} />
          <span>{t('island.actCapture')}</span>
        </button>
        <button
          type="button"
          className="isl-shelf__act"
          onClick={(e) => {
            e.stopPropagation();
            onCapture('ocr');
          }}
        >
          <ScanText size={12} strokeWidth={2.1} />
          <span>{t('island.actOcr')}</span>
        </button>
        <button
          type="button"
          className="isl-shelf__act"
          onClick={(e) => {
            e.stopPropagation();
            onCapture('translate');
          }}
        >
          <Languages size={12} strokeWidth={2.1} />
          <span>{t('island.actTranslate')}</span>
        </button>
        <button
          type="button"
          className="isl-shelf__act"
          onClick={(e) => {
            e.stopPropagation();
            onQuickNote();
          }}
        >
          <StickyNote size={12} strokeWidth={2.1} />
          <span>{t('island.actNote')}</span>
        </button>
      </div>
    </div>
  );
});

/* ───────────────────────── 系统控制中心（3 Bento 指标 + 网速 + 闭麦 + 防息屏 + 音量） ───────────────────────── */

function MiniGauge({ pct, color, center }: { pct: number; color: string; center: string }) {
  const size = 38;
  const stroke = 3.4;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, pct));
  return (
    <span className="isl-sys__ring">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ transform: 'rotate(-90deg)' }} aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} stroke="rgba(255,255,255,0.12)" strokeWidth={stroke} fill="none" />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          stroke={color}
          strokeWidth={stroke}
          fill="none"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - clamped / 100)}
          style={{ transition: 'stroke-dashoffset 520ms cubic-bezier(0.22, 1, 0.36, 1)' }}
        />
      </svg>
      <strong className="cn-numeric">{center}</strong>
    </span>
  );
}

function CpuSparkline({ samples }: { samples: number[] }) {
  if (samples.length < 2) return null;
  const w = 54;
  const h = 13;
  const pts = samples
    .map((v, i) => {
      const x = (i / Math.max(1, samples.length - 1)) * w;
      const y = h - (Math.max(4, Math.min(100, v)) / 100) * (h - 2) - 1;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg className="isl-sys__spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <polyline fill="none" stroke="#38bdf8" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" points={pts} />
    </svg>
  );
}

export const SystemPanel = memo(function SystemPanel({
  snap,
  cpuHistory,
  micMuted,
  keepAwake,
  onSetVolume,
  onToggleMic,
  onToggleAwake,
  onInteractingChange,
}: {
  snap: IslandSystemSnapshot | null;
  cpuHistory: number[];
  micMuted?: boolean | null;
  keepAwake?: boolean;
  onSetVolume: (level: number | null, muted: boolean | null) => void;
  onToggleMic?: () => void;
  onToggleAwake?: () => void;
  onInteractingChange: (active: boolean) => void;
}) {
  const { t } = useTranslation();
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragVol, setDragVol] = useState<number | null>(null);

  const cpu = Math.round(snap?.cpuPct ?? 0);
  const mem = Math.round(snap?.memPct ?? 0);
  const memSub = snap && snap.memTotalMb > 0 ? formatMemGb(snap.memUsedMb, snap.memTotalMb) : '—';
  const hasBat = Boolean(snap?.hasBattery && snap.batteryPct !== null);
  const batPct = snap?.batteryPct ?? 0;
  const batColor = snap?.charging
    ? ISLAND_COLORS.green
    : batPct <= 15
      ? '#ff453a'
      : batPct <= 25
        ? ISLAND_COLORS.orange
        : ISLAND_COLORS.green;

  const shownVol = dragVol ?? (snap?.volume ?? 0.5);
  const muted = dragVol === null && Boolean(snap?.muted);
  const volPct = Math.round(Math.max(0, Math.min(1, shownVol)) * 100);
  const VolIcon = muted || volPct === 0 ? VolumeX : volPct < 48 ? Volume1 : Volume2;

  const effectiveMic = micMuted !== undefined ? micMuted : (snap?.micMuted ?? null);
  const effectiveAwake = keepAwake !== undefined ? keepAwake : Boolean(snap?.keepAwake);

  const volFromPointer = (clientX: number): number => {
    const el = trackRef.current;
    if (!el) return shownVol;
    const rect = el.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
  };

  const handleDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    onInteractingChange(true);
    const v = volFromPointer(e.clientX);
    setDragVol(v);
    onSetVolume(v, null);
  };

  const handleMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragVol === null) return;
    const v = volFromPointer(e.clientX);
    setDragVol(v);
    onSetVolume(v, null);
  };

  const handleUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragVol === null) return;
    e.stopPropagation();
    const v = volFromPointer(e.clientX);
    setDragVol(null);
    onInteractingChange(false);
    onSetVolume(v, null);
  };

  return (
    <div className="isl-sys">
      {/* 3 宫格 Bento 指标 */}
      <div className="isl-sys__tiles">
        <div className="isl-sys__tile">
          <MiniGauge pct={cpu} color="#38bdf8" center={`${cpu}%`} />
          <div className="isl-sys__gmeta">
            <span className="isl-sys__glabel">
              <Cpu size={10} strokeWidth={2.2} />
              <em>CPU</em>
            </span>
            {cpuHistory.length >= 2 ? (
              <CpuSparkline samples={cpuHistory} />
            ) : (
              <span className="isl-sys__gsub">{t('island.sysLive')}</span>
            )}
          </div>
        </div>

        <div className="isl-sys__tile">
          <MiniGauge pct={mem} color="#a78bfa" center={`${mem}%`} />
          <div className="isl-sys__gmeta">
            <span className="isl-sys__glabel">
              <MemoryStick size={10} strokeWidth={2.2} />
              <em>{t('island.sysMem')}</em>
            </span>
            <span className="isl-sys__gsub cn-numeric">{memSub}</span>
          </div>
        </div>

        <div className="isl-sys__tile">
          {hasBat ? (
            <>
              <MiniGauge pct={batPct} color={batColor} center={`${batPct}%`} />
              <div className="isl-sys__gmeta">
                <span className="isl-sys__glabel">
                  {snap?.charging ? <BatteryCharging size={10} strokeWidth={2.2} /> : <Battery size={10} strokeWidth={2.2} />}
                  <em>{snap?.charging ? t('island.charging') : t('island.sysBattery')}</em>
                </span>
                <span className="isl-sys__gsub">{snap?.charging ? t('island.acPower') : t('island.onBattery')}</span>
              </div>
            </>
          ) : (
            <>
              <MiniGauge
                pct={Math.min(100, ((snap?.uptimeSecs ?? 0) / 86_400) * 100)}
                color={ISLAND_COLORS.teal}
                center={formatUptime(snap?.uptimeSecs ?? 60)}
              />
              <div className="isl-sys__gmeta">
                <span className="isl-sys__glabel">
                  <Clock3 size={10} strokeWidth={2.2} />
                  <em>{t('island.sysUptime')}</em>
                </span>
                <span className="isl-sys__gsub">{t('island.acPower')}</span>
              </div>
            </>
          )}
        </div>
      </div>

      {/* 实时上下行网速 + 一键闭麦 + 防息屏咖啡杯 */}
      <div className="isl-sys__ctrl-row">
        <div className="isl-sys__net cn-numeric" title={t('island.sysNet')}>
          <span className="is-down">
            <ArrowDown size={10} strokeWidth={2.5} />
            {formatNetSpeed(snap?.netDownBps ?? 0)}
          </span>
          <span className="is-up">
            <ArrowUp size={10} strokeWidth={2.5} />
            {formatNetSpeed(snap?.netUpBps ?? 0)}
          </span>
        </div>

        <div className="isl-sys__toggles">
          <button
            type="button"
            className={`isl-sys__qbtn${effectiveMic === true ? ' is-danger' : ''}`}
            disabled={effectiveMic === null || !onToggleMic}
            title={effectiveMic === null ? t('island.micUnavailable') : effectiveMic ? t('island.micUnmute') : t('island.micMute')}
            onClick={(e) => {
              e.stopPropagation();
              onToggleMic?.();
            }}
          >
            {effectiveMic ? <MicOff size={11} strokeWidth={2.3} /> : <Mic size={11} strokeWidth={2.2} />}
            <span>{effectiveMic ? t('island.micMutedShort') : t('island.micShort')}</span>
          </button>

          <button
            type="button"
            className={`isl-sys__qbtn${effectiveAwake ? ' is-warm' : ''}`}
            disabled={!onToggleAwake}
            title={effectiveAwake ? t('island.awakeDisable') : t('island.awakeEnable')}
            onClick={(e) => {
              e.stopPropagation();
              onToggleAwake?.();
            }}
          >
            <Coffee size={11} strokeWidth={2.2} />
            <span>{effectiveAwake ? t('island.awakeOn') : t('island.awakeOff')}</span>
          </button>
        </div>
      </div>

      {/* 系统主音量滑块 */}
      <div className={`isl-sys__vol${muted ? ' is-muted' : ''}`}>
        <button
          type="button"
          className="isl-sys__mute"
          aria-label={muted ? t('island.unmute') : t('island.muted')}
          onClick={(e) => {
            e.stopPropagation();
            onSetVolume(null, !muted);
          }}
        >
          <VolIcon size={14} strokeWidth={2.1} />
        </button>
        <div
          ref={trackRef}
          className={`isl-sys__vtrack${dragVol !== null ? ' is-scrubbing' : ''}`}
          role="slider"
          aria-label={t('island.sysVolume')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={muted ? 0 : volPct}
          onPointerDown={handleDown}
          onPointerMove={handleMove}
          onPointerUp={handleUp}
          onPointerCancel={() => {
            setDragVol(null);
            onInteractingChange(false);
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="isl-sys__vbg">
            <span className="isl-sys__vfill" style={{ width: `${muted ? 0 : volPct}%` }} />
          </div>
        </div>
        <span className="isl-sys__vpct cn-numeric">{muted ? t('island.muted') : `${volPct}%`}</span>
      </div>
    </div>
  );
});
