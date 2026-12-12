// macOS 风格精装笔记本新建 / 编辑原生顶层 <dialog>（closedby="any" + @starting-style 进退场 + 实时迷你封面预览）。

import { Check, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { closeTopLayerDialog } from '@/lib/motion';
import type { NoteFolderColor } from '@/lib/types';
import { confirmDialog } from '@/ui/overlays';

import { FOLDER_SWATCHES, swatchOfFolder } from './folderTheme';
import { useNotesShelf } from './useNotesShelfState';

export function FolderDialog() {
  const { t } = useTranslation();
  const shelf = useNotesShelf();
  const { open, mode, folder } = shelf.folderModal;
  const titleId = useId();

  const [name, setName] = useState('');
  const [color, setColor] = useState<NoteFolderColor>('blue');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const requestClose = useCallback(() => {
    const dlg = dialogRef.current;
    if (dlg?.open) {
      void closeTopLayerDialog(dlg).then(() => shelf.closeFolderModal());
    } else {
      shelf.closeFolderModal();
    }
  }, [shelf]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      setName(mode === 'edit' && folder ? folder.name : '');
      setColor(mode === 'edit' && folder ? folder.color : 'blue');
      if (!dlg.open) {
        dlg.removeAttribute('data-closing');
        dlg.showModal();
      }
      window.requestAnimationFrame(() => inputRef.current?.focus());
    } else if (dlg.open) {
      void closeTopLayerDialog(dlg);
    }
  }, [folder, mode, open]);

  const swatch = swatchOfFolder(color);

  return (
    <dialog
      ref={dialogRef}
      className="ns-native-dialog ns-modal-dialog"
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
      onCancel={(e) => {
        e.preventDefault();
        requestClose();
      }}
      onClose={() => {
        if (shelf.folderModal.open) shelf.closeFolderModal();
      }}
      onClick={(e) => {
        // Safari 等尚未支持 closedby="any" 时的标准边界回退
        if ('closedBy' in HTMLDialogElement.prototype) return;
        const dlg = dialogRef.current;
        if (!dlg || e.target !== dlg) return;
        const rect = dlg.getBoundingClientRect();
        const inside =
          rect.top <= e.clientY &&
          e.clientY <= rect.top + rect.height &&
          rect.left <= e.clientX &&
          e.clientX <= rect.left + rect.width;
        if (!inside) requestClose();
      }}
    >
      <form
        className="ns-modal-card"
        onSubmit={(e) => {
          e.preventDefault();
          void shelf.saveFolderModal(name, color);
        }}
      >
        <div className="ns-modal-card__head">
          <h2 id={titleId} className="ns-modal-card__title">
            {mode === 'edit' ? t('notes.shelf.editFolderTitle') : t('notes.shelf.createFolderTitle')}
          </h2>
          <button
            type="button"
            className="ns-subtle-icon-btn"
            aria-label={t('common.close')}
            onClick={requestClose}
          >
            <X size={14} strokeWidth={2} />
          </button>
        </div>

        <div className="ns-modal-preview-row">
          <div
            className="ns-book is-preview-mini"
            style={
              {
                '--ns-book-bg-light': swatch.coverBg,
                '--ns-book-bg-dark': swatch.coverBgDark,
                '--ns-book-ink-light': swatch.coverInk,
                '--ns-book-ink-dark': swatch.coverInkDark,
                '--ns-book-shadow': swatch.shadow,
              } as React.CSSProperties
            }
          >
            <div className="ns-book__cover">
              <span className="ns-book__spine" aria-hidden="true" />
              <span className="ns-book__sheen" aria-hidden="true" />
              <div className="ns-book__info">
                <div className="ns-book__name">
                  {name.trim() || t('notes.shelf.folderNamePlaceholder')}
                </div>
              </div>
            </div>
          </div>

          <div className="ns-modal-fields">
            <input
              ref={inputRef}
              type="text"
              className="ns-modal-input"
              value={name}
              maxLength={48}
              placeholder={t('notes.shelf.folderNamePlaceholder')}
              onChange={(e) => setName(e.target.value)}
            />

            <div className="ns-modal-swatches">
              {FOLDER_SWATCHES.map((sw) => {
                const selected = sw.id === swatch.id;
                return (
                  <button
                    key={sw.id}
                    type="button"
                    className={`ns-modal-swatch${selected ? ' is-selected' : ''}`}
                    style={{ background: sw.coverBg }}
                    aria-label={sw.id}
                    aria-pressed={selected}
                    onClick={() => setColor(sw.id)}
                  >
                    {selected && <Check size={12} strokeWidth={2.8} color={sw.coverInk} />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="ns-modal-foot">
          {mode === 'edit' && folder ? (
            <button
              type="button"
              className="ns-modal-btn is-danger"
              onClick={() => {
                void confirmDialog({
                  title: t('notes.shelf.deleteFolder'),
                  body: t('notes.shelf.deleteFolderDesc', { name: folder.name }),
                  confirmLabel: t('common.delete'),
                  danger: true,
                }).then((ok) => {
                  if (ok) {
                    requestClose();
                    void shelf.deleteFolder(folder);
                  }
                });
              }}
            >
              <Trash2 size={13} strokeWidth={2} />
              <span>{t('notes.shelf.deleteFolder')}</span>
            </button>
          ) : (
            <span />
          )}

          <div className="ns-modal-foot__right">
            <button type="button" className="ns-modal-btn" onClick={requestClose}>
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              className="ns-modal-btn is-primary"
              disabled={!name.trim()}
            >
              {t('common.save')}
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
