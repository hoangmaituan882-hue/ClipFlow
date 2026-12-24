// 灵动岛扩展小组件：
// - ShelfPanel：2×2 呼吸感剪贴板卡片 + 三槽语境化拖放工作台（暂存 / 识字贴图 / 问 AI）+ 文件一键打包 ZIP / 定位 / 贴图 / 识字

import './styles/panel-shelf.css';

import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowDownToLine,
  Check,
  Copy,
  Crop,
  File,
  FileText,
  Folder,
  FolderOpen,
  KeyRound,
  Languages,
  Link2,
  Package,
  Pin,
  ScanText,
  Sparkles,
  StickyNote,
  Trash2,
  X,
} from 'lucide-react';
import { memo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { assetUrl } from '@/lib/platform';
import type { CaptureIntent, ClipItem } from '@/lib/types';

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
