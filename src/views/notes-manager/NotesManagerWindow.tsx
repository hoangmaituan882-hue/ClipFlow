// macOS 风格独立「所有笔记」浮窗（notes-manager，快捷键 Alt+Shift+L 打开）。
// 支持设置切换：默认全新「书架画布」模式（NotesShelfWindow），可无改动切回原版「经典双栏」模式（NotesManagerPanel）。

import './notes-manager.css';

import { getCurrentWindow } from '@tauri-apps/api/window';
import { lazy, Suspense, useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { useLiveInvalidation } from '@/lib/queries';
import { useSettings } from '@/lib/settings';

const LazyNotesManagerPanel = lazy(() =>
  import('./NotesManagerPanel').then((m) => ({ default: m.NotesManagerPanel })),
);
const LazyNotesShelfWindow = lazy(() =>
  import('./shelf/NotesShelfWorkspace').then((m) => ({ default: m.NotesShelfWindow })),
);

export default function NotesManagerWindow() {
  const { t } = useTranslation();
  const settings = useSettings();
  useLiveInvalidation();

  const layout = settings?.notes?.managerLayout ?? 'shelf';

  // Esc 关闭/隐藏所有笔记浮窗（若有弹窗、命令面板或 `/` 菜单打开则先交给浮层自行关闭）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !document.querySelector(
          'dialog[open], .ns-cmd-panel, .ns-modal-card, .ns-peek-card, .ns-onb-overlay, .hmn-slash-menu',
        )
      ) {
        void getCurrentWindow().close();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  if (layout !== 'classic') {
    return (
      <Suspense fallback={null}>
        <LazyNotesShelfWindow />
      </Suspense>
    );
  }

  const win = getCurrentWindow();

  return (
    <div className="hmn-mgr-window">
      <header className="hmn-mgr-titlebar" data-tauri-drag-region>
        <div className="hmn-traffic">
          <button
            type="button"
            className="hmn-traffic__btn hmn-traffic__btn--close"
            data-tip={t('notes.close')}
            aria-label={t('notes.close')}
            onClick={() => void win.close()}
          />
          <button
            type="button"
            className="hmn-traffic__btn hmn-traffic__btn--min"
            data-tip={t('window.minimize')}
            aria-label={t('window.minimize')}
            onClick={() => void win.minimize()}
          />
          <button
            type="button"
            className="hmn-traffic__btn hmn-traffic__btn--max"
            data-tip={t('window.maximize')}
            aria-label={t('window.maximize')}
            onClick={() => void win.toggleMaximize()}
          />
        </div>
        <span className="hmn-mgr-titlebar__label">{t('notes.allNotes')}</span>
      </header>
      <Suspense fallback={null}>
        <LazyNotesManagerPanel />
      </Suspense>
    </div>
  );
}
