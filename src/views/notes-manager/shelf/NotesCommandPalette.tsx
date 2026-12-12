// Spotlight 风格居中毛玻璃命令面板（原生顶层 <dialog closedby="any"> + @starting-style 进退场）：
// 快捷键 Ctrl+O / Ctrl+K 呼出，原生焦点捕获、Esc/点击外部轻关闭、上下键导航与即时检索。

import {
  Archive,
  Calendar,
  Cloud,
  Download,
  FileText,
  Folder,
  FolderPlus,
  Home,
  PanelLeft,
  Plus,
  Search,
  Sparkles,
  Upload,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { closeTopLayerDialog } from '@/lib/motion';
import { isMac } from '@/lib/platform';

import { swatchOfFolder } from './folderTheme';
import { useNotesShelf } from './useNotesShelfState';

interface PaletteItem {
  id: string;
  group: 'commands' | 'folders' | 'notes';
  label: string;
  sub?: string;
  shortcut?: string;
  icon: LucideIcon;
  dotColor?: string;
  run: () => void;
}

export function NotesCommandPalette() {
  const { t } = useTranslation();
  const shelf = useNotesShelf();
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const mod = isMac ? '⌘' : 'Ctrl+';

  const requestClose = useCallback(() => {
    const dlg = dialogRef.current;
    if (dlg?.open) {
      void closeTopLayerDialog(dlg).then(() => shelf.setCommandOpen(false));
    } else {
      shelf.setCommandOpen(false);
    }
  }, [shelf]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (shelf.commandOpen) {
      setQuery('');
      setActiveIdx(0);
      if (!dlg.open) {
        dlg.removeAttribute('data-closing');
        dlg.showModal();
      }
      window.requestAnimationFrame(() => inputRef.current?.focus());
    } else if (dlg.open) {
      void closeTopLayerDialog(dlg);
    }
  }, [shelf.commandOpen]);

  const items = useMemo<PaletteItem[]>(() => {
    const close = () => requestClose();
    const cmds: PaletteItem[] = [
      {
        id: 'cmd-new-note',
        group: 'commands',
        label: t('notes.shelf.newNote'),
        shortcut: `${mod}N`,
        icon: Plus,
        run: () => {
          close();
          void shelf.createNote();
        },
      },
      {
        id: 'cmd-today',
        group: 'commands',
        label: t('notes.shelf.todaysNote'),
        icon: Calendar,
        run: () => {
          close();
          void shelf.openTodaysNote();
        },
      },
      {
        id: 'cmd-new-tab',
        group: 'commands',
        label: t('notes.shelf.newTab'),
        shortcut: `${mod}T`,
        icon: Plus,
        run: () => {
          close();
          shelf.openNewBlankTab();
        },
      },
      {
        id: 'cmd-new-folder',
        group: 'commands',
        label: t('notes.shelf.newFolder'),
        shortcut: `⇧${mod}N`,
        icon: FolderPlus,
        run: () => {
          close();
          shelf.openCreateFolderModal();
        },
      },
      {
        id: 'cmd-toggle-sidebar',
        group: 'commands',
        label: t('notes.shelf.toggleSidebar'),
        shortcut: `${mod}\\`,
        icon: PanelLeft,
        run: () => {
          close();
          shelf.setSidebarOpen((v) => !v);
        },
      },
      {
        id: 'cmd-home',
        group: 'commands',
        label: t('notes.shelf.activeSpace'),
        icon: Home,
        run: () => {
          close();
          shelf.setSpace('active');
          shelf.openHome();
        },
      },
      {
        id: 'cmd-archive-space',
        group: 'commands',
        label: t('notes.shelf.archivedSpace'),
        icon: Archive,
        run: () => {
          close();
          shelf.setSpace(shelf.space === 'archived' ? 'active' : 'archived');
          shelf.openHome();
        },
      },
      {
        id: 'cmd-import',
        group: 'commands',
        label: t('notes.shelf.importAction'),
        icon: Upload,
        run: () => {
          close();
          void shelf.importNotes();
        },
      },
      {
        id: 'cmd-export',
        group: 'commands',
        label: t('notes.shelf.exportAction'),
        icon: Download,
        run: () => {
          close();
          void shelf.exportAllNotes();
        },
      },
      {
        id: 'cmd-sync',
        group: 'commands',
        label: t('notes.shelf.syncAction'),
        icon: Cloud,
        run: () => {
          close();
          void shelf.syncNow();
        },
      },
      {
        id: 'cmd-replay-onboarding',
        group: 'commands',
        label: t('notes.shelf.replayOnboarding'),
        icon: Sparkles,
        run: () => {
          close();
          shelf.replayOnboarding();
        },
      },
    ];

    const folderItems: PaletteItem[] = shelf.folders.map((f) => ({
      id: `folder-${f.id}`,
      group: 'folders',
      label: f.name,
      sub: t('notes.shelf.notesCount', { count: (shelf.notesByFolder.get(f.id) ?? []).length }),
      icon: Folder,
      dotColor: swatchOfFolder(f.color).accent,
      run: () => {
        close();
        shelf.setSpace('active');
        shelf.openFolder(f.id);
      },
    }));

    const noteItems: PaletteItem[] = shelf.allNotes.slice(0, 80).map((n) => {
      const f = n.folderId ? shelf.folderMap.get(n.folderId) : null;
      return {
        id: `note-${n.id}`,
        group: 'notes',
        label: n.title.trim() || t('notes.shelf.untitled'),
        sub: f?.name,
        icon: FileText,
        dotColor: f ? swatchOfFolder(f.color).accent : undefined,
        run: () => {
          close();
          shelf.openNote(n.id, n.folderId);
        },
      };
    });

    const q = query.trim().toLowerCase();
    const combined = [...cmds, ...folderItems, ...noteItems];
    if (!q) {
      return [...cmds, ...folderItems.slice(0, 5), ...noteItems.slice(0, 8)];
    }
    return combined.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        (item.sub?.toLowerCase().includes(q) ?? false),
    );
  }, [mod, query, requestClose, shelf, t]);

  useEffect(() => {
    setActiveIdx((idx) => Math.min(idx, Math.max(0, items.length - 1)));
  }, [items.length]);

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>('.ns-cmd__item.is-active');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx]);

  return (
    <dialog
      ref={dialogRef}
      className="ns-native-dialog ns-cmd-dialog"
      aria-label={t('notes.shelf.openCommandPalette')}
      {...({ closedby: 'any' } as Record<string, string>)}
      onCancel={(e) => {
        e.preventDefault();
        requestClose();
      }}
      onClose={() => {
        if (shelf.commandOpen) shelf.setCommandOpen(false);
      }}
      onClick={(e) => {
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
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown' && items.length > 0) {
          e.preventDefault();
          setActiveIdx((i) => (i + 1) % items.length);
          return;
        }
        if (e.key === 'ArrowUp' && items.length > 0) {
          e.preventDefault();
          setActiveIdx((i) => (i - 1 + items.length) % items.length);
          return;
        }
        if (e.key === 'Enter') {
          const picked = items[activeIdx];
          if (picked) {
            e.preventDefault();
            picked.run();
          }
        }
      }}
    >
      <div className="ns-cmd-panel">
        <div className="ns-cmd__input-row">
          <Search size={15} strokeWidth={2} className="ns-cmd__search-icon" />
          <input
            ref={inputRef}
            type="text"
            className="ns-cmd__input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            placeholder={t('notes.shelf.commandPlaceholder')}
          />
          {query ? (
            <button
              type="button"
              className="ns-cmd__clear"
              aria-label={t('common.clear')}
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
            >
              <X size={13} strokeWidth={2} />
            </button>
          ) : (
            <button
              type="button"
              className="ns-cmd__clear"
              aria-label={t('common.close')}
              onClick={requestClose}
            >
              <X size={13} strokeWidth={2} />
            </button>
          )}
        </div>

        <div ref={listRef} className="ns-cmd__list" role="listbox">
          {items.length === 0 ? (
            <div className="ns-cmd__empty">{t('notes.shelf.noCommandMatch')}</div>
          ) : (
            items.map((item, idx) => {
              const Icon = item.icon;
              const active = idx === activeIdx;
              const prevGroup = idx > 0 ? items[idx - 1]!.group : null;
              const showHeading = prevGroup !== item.group;
              const groupLabel =
                item.group === 'commands'
                  ? t('notes.shelf.commandsGroup')
                  : item.group === 'folders'
                    ? t('notes.shelf.foldersGroup')
                    : t('notes.shelf.notesGroup');

              return (
                <div key={item.id}>
                  {showHeading && <div className="ns-cmd__group">{groupLabel}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`ns-cmd__item${active ? ' is-active' : ''}`}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => item.run()}
                  >
                    {item.dotColor ? (
                      <span
                        className="ns-cmd__dot"
                        style={{ background: item.dotColor }}
                      />
                    ) : (
                      <Icon size={14} strokeWidth={1.85} className="ns-cmd__icon" />
                    )}
                    <span className="ns-cmd__label">{item.label}</span>
                    {item.sub && <span className="ns-cmd__sub">{item.sub}</span>}
                    {item.shortcut && <kbd className="ns-cmd__kbd">{item.shortcut}</kbd>}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </dialog>
  );
}
