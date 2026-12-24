import { Ban, Clipboard, Download, ImagePlus, Move, Scissors } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { notes } from '@/lib/ipc/workspace';
import type {
  CustomStickerAsset,
  NoteCutoutStatus,
  NoteStickerConfig,
  NoteStickerFrame,
} from '@/lib/types';
import { notify } from '@/ui/host';

import { NoteStickerThumb } from './NoteStickerLayer';
import {
  BUILTIN_STICKERS,
  createAssetSticker,
  createDefaultSticker,
  normalizeSticker,
  STICKER_CATEGORIES,
  type StickerCategory,
} from './noteStickers';

const ANCHORS: readonly NoteStickerConfig['anchor'][] = ['tl', 'tr', 'bl', 'br'] as const;
const FRAMES: readonly NoteStickerFrame[] = ['none', 'polaroid', 'circle'] as const;

export interface NoteStickerPickerProps {
  value: NoteStickerConfig | null | undefined;
  onChange: (next: NoteStickerConfig | null) => void;
  onStartDirectEdit?: () => void;
}

export function NoteStickerPicker({
  value,
  onChange,
  onStartDirectEdit,
}: NoteStickerPickerProps) {
  const { t } = useTranslation();
  const [cat, setCat] = useState<'all' | 'photo' | StickerCategory>('all');
  const [customAssets, setCustomAssets] = useState<CustomStickerAsset[]>([]);
  const [autoCutout, setAutoCutout] = useState(true);
  const [busy, setBusy] = useState(false);
  const [cutoutStatus, setCutoutStatus] = useState<NoteCutoutStatus | null>(null);
  const active = normalizeSticker(value);

  useEffect(() => {
    void notes.stickerList().then(setCustomAssets).catch(() => undefined);
    void notes.cutoutStatus().then(setCutoutStatus).catch(() => undefined);
  }, []);

  const visible =
    cat === 'all'
      ? BUILTIN_STICKERS
      : cat === 'photo'
        ? []
        : BUILTIN_STICKERS.filter((s) => s.category === cat);

  const handleImportFile = async () => {
    setBusy(true);
    try {
      const asset = await notes.stickerImportFile(autoCutout);
      if (asset) {
        setCustomAssets((prev) => [asset, ...prev.filter((a) => a.assetId !== asset.assetId)]);
        onChange(createAssetSticker(asset.assetId, active?.frame ?? 'none'));
        setCat('photo');
      }
    } catch (err) {
      notify.error(err);
    } finally {
      setBusy(false);
    }
  };

  const handleImportClipboard = async () => {
    setBusy(true);
    try {
      const asset = await notes.stickerImportClipboard(autoCutout);
      setCustomAssets((prev) => [asset, ...prev.filter((a) => a.assetId !== asset.assetId)]);
      onChange(createAssetSticker(asset.assetId, active?.frame ?? 'none'));
      setCat('photo');
    } catch (err) {
      notify.error(err);
    } finally {
      setBusy(false);
    }
  };

  const handleCutoutCurrent = async () => {
    if (!active || active.source !== 'asset') return;
    setBusy(true);
    try {
      const asset = await notes.stickerCutout(active.assetId);
      setCustomAssets((prev) => [asset, ...prev.filter((a) => a.assetId !== asset.assetId)]);
      onChange({ ...active, assetId: asset.assetId, outline: true });
    } catch (err) {
      notify.error(err);
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadModel = async () => {
    setBusy(true);
    try {
      const next = await notes.cutoutDownload();
      setCutoutStatus(next);
      notify.success(t('notes.sticker.modelReady'));
    } catch (err) {
      notify.error(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="hmn-ap-section">
      <div className="hmn-ap-label">
        <span>{t('notes.sticker.title')}</span>
        {active && onStartDirectEdit && (
          <button type="button" className="hmn-ap-tool-btn" onClick={onStartDirectEdit}>
            <Move size={10} /> {t('notes.sticker.dragAdjust')}
          </button>
        )}
      </div>

      <div className="hmn-ap-chips">
        <button
          type="button"
          className={`hmn-ap-chip${cat === 'all' ? ' is-active' : ''}`}
          onClick={() => setCat('all')}
        >
          {t('notes.sticker.categories.all')}
        </button>
        <button
          type="button"
          className={`hmn-ap-chip${cat === 'photo' ? ' is-active' : ''}`}
          onClick={() => setCat('photo')}
        >
          {t('notes.sticker.categories.photo')}
        </button>
        {STICKER_CATEGORIES.map((c) => (
          <button
            key={c}
            type="button"
            className={`hmn-ap-chip${cat === c ? ' is-active' : ''}`}
            onClick={() => setCat(c)}
          >
            {t(`notes.sticker.categories.${c}`)}
          </button>
        ))}
      </div>

      {/* 照片贴纸导入与一键主体抠图工具栏 */}
      {cat === 'photo' && (
        <div className="hmn-sticker-photo-bar">
          <div className="hmn-ap-tools">
            <button
              type="button"
              className="hmn-ap-tool-btn"
              disabled={busy}
              onClick={() => void handleImportFile()}
            >
              <ImagePlus size={11} /> {t('notes.sticker.importPhoto')}
            </button>
            <button
              type="button"
              className="hmn-ap-tool-btn"
              disabled={busy}
              onClick={() => void handleImportClipboard()}
            >
              <Clipboard size={11} /> {t('notes.sticker.fromClipboard')}
            </button>
            <button
              type="button"
              className={`hmn-ap-chip${autoCutout ? ' is-active' : ''}`}
              onClick={() => setAutoCutout((v) => !v)}
            >
              <Scissors size={10} /> {t('notes.sticker.autoCutout')}
            </button>
          </div>
          {cutoutStatus && !cutoutStatus.modelReady && (
            <button
              type="button"
              className="hmn-ap-tool-btn"
              disabled={busy || cutoutStatus.downloading}
              onClick={() => void handleDownloadModel()}
            >
              <Download size={10} />{' '}
              {cutoutStatus.downloading
                ? t('notes.sticker.downloadingModel')
                : t('notes.sticker.downloadOnnx')}
            </button>
          )}
        </div>
      )}

      <div className="hmn-sticker-grid">
        <button
          type="button"
          className={`hmn-sticker-cell${!active ? ' is-selected' : ''}`}
          title={t('notes.sticker.none')}
          aria-label={t('notes.sticker.none')}
          onClick={() => onChange(null)}
        >
          <Ban size={15} strokeWidth={1.8} />
        </button>

        {cat === 'photo'
          ? customAssets.map((item) => {
              const selected = active?.source === 'asset' && active.assetId === item.assetId;
              return (
                <button
                  key={item.assetId}
                  type="button"
                  className={`hmn-sticker-cell${selected ? ' is-selected' : ''}`}
                  aria-label={item.assetId}
                  onClick={() =>
                    onChange(
                      active
                        ? { ...active, source: 'asset', assetId: item.assetId }
                        : createAssetSticker(item.assetId),
                    )
                  }
                >
                  <NoteStickerThumb source="asset" assetId={item.assetId} size={28} />
                </button>
              );
            })
          : visible.map((item) => {
              const selected = active?.source === 'builtin' && active.assetId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`hmn-sticker-cell${selected ? ' is-selected' : ''}`}
                  title={item.id}
                  aria-label={item.id}
                  onClick={() =>
                    onChange(
                      active
                        ? { ...active, source: 'builtin', assetId: item.id, frame: undefined }
                        : createDefaultSticker(item.id),
                    )
                  }
                >
                  <NoteStickerThumb assetId={item.id} size={26} />
                </button>
              );
            })}
      </div>

      {active && (
        <div className="hmn-sticker-controls">
          {active.source === 'asset' && (
            <div className="hmn-ap-row">
              <div className="hmn-ap-chips">
                {FRAMES.map((frame) => (
                  <button
                    key={frame}
                    type="button"
                    className={`hmn-ap-chip${(active.frame ?? 'none') === frame ? ' is-active' : ''}`}
                    onClick={() => onChange({ ...active, frame })}
                  >
                    {t(`notes.sticker.frames.${frame}`)}
                  </button>
                ))}
                <button
                  type="button"
                  className="hmn-ap-tool-btn"
                  disabled={busy}
                  onClick={() => void handleCutoutCurrent()}
                >
                  <Scissors size={10} /> {t('notes.sticker.cutoutNow')}
                </button>
              </div>
            </div>
          )}

          <div className="hmn-ap-row">
            <span className="hmn-ap-label">{t('notes.sticker.corner')}</span>
            <div className="hmn-ap-chips">
              {ANCHORS.map((a) => (
                <button
                  key={a}
                  type="button"
                  className={`hmn-ap-chip${active.anchor === a ? ' is-active' : ''}`}
                  onClick={() => onChange({ ...active, anchor: a, offsetX: 0, offsetY: 0 })}
                >
                  {t(`notes.sticker.anchors.${a}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="hmn-ap-label">
            <span>{t('notes.sticker.opacity')}</span>
            <span>{Math.round(active.opacity * 100)}%</span>
          </div>
          <input
            type="range"
            className="hmn-ap-range"
            min={15}
            max={100}
            step={5}
            value={Math.round(active.opacity * 100)}
            onChange={(e) => onChange({ ...active, opacity: Number(e.target.value) / 100 })}
          />

          <div className="hmn-ap-label">
            <span>{t('notes.sticker.scale')}</span>
            <span>{Math.round(active.scale * 100)}%</span>
          </div>
          <input
            type="range"
            className="hmn-ap-range"
            min={16}
            max={48}
            step={2}
            value={Math.round(active.scale * 100)}
            onChange={(e) => onChange({ ...active, scale: Number(e.target.value) / 100 })}
          />

          <div className="hmn-ap-chips">
            <button
              type="button"
              className={`hmn-ap-chip${active.outline ? ' is-active' : ''}`}
              onClick={() => onChange({ ...active, outline: !active.outline })}
            >
              {t('notes.sticker.outline')}
            </button>
            <button
              type="button"
              className={`hmn-ap-chip${active.textHalo ? ' is-active' : ''}`}
              onClick={() => onChange({ ...active, textHalo: !active.textHalo })}
            >
              {t('notes.sticker.textHalo')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
