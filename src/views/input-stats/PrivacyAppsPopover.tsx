// 隐私屏蔽软件矩阵浮层（精准复刻参考图 4 右下角 `Works in — 12 of 14` 圆角瓷砖网格）。
// 可打断、可回退动效设计：
// - 全程由纯 CSS transition 驱动（展开 240ms、收起 150ms），连续快速点击开关时从当前帧无缝原路回退，绝不跳帧；
// - 物理 Toggle 滑块改用纯弹簧 transition，高速连点同样顺滑回弹不闪烁。

import { Check, Plus, ShieldCheck, Slash, X } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { assetUrl } from '@/lib/platform';
import type { KnownInputApp } from '@/lib/types';

import { appMonogram } from './tklLayout';

interface PrivacyAppsPopoverProps {
  open: boolean;
  onClose: () => void;
  apps: KnownInputApp[];
  excludedApps: string[];
  ignoreAutoRepeat: boolean;
  onToggleApp: (appId: string) => void;
  onAddCustomApp: (exeName: string) => void;
  onToggleAutoRepeat: (next: boolean) => void;
}

export const PrivacyAppsPopover = memo(function PrivacyAppsPopover({
  open,
  onClose,
  apps,
  excludedApps,
  ignoreAutoRepeat,
  onToggleApp,
  onAddCustomApp,
  onToggleAutoRepeat,
}: PrivacyAppsPopoverProps) {
  const { t } = useTranslation();
  const [customExe, setCustomExe] = useState('');
  const popRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popRef.current && !popRef.current.contains(target)) {
        // 如果点的是触发按钮本身，交由按钮 onClick 处理，避免“先关又开”闪烁
        if ((target as HTMLElement).closest?.('[data-privacy-trigger="true"]')) {
          return;
        }
        onClose();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  const trackedCount = apps.filter((a) => !a.excluded).length;

  const submitCustom = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = customExe.trim().toLowerCase();
    if (!cleaned) return;
    onAddCustomApp(cleaned);
    setCustomExe('');
  };

  return (
    <div
      ref={popRef}
      className="is-privacy-pop"
      data-open={open}
      role="dialog"
      aria-hidden={!open}
      aria-label={t('inputStats.privacyTitle')}
    >
      <div className="is-privacy-pop__head">
        <div className="is-privacy-pop__title">
          <ShieldCheck size={14} strokeWidth={1.9} />
          <span>{t('inputStats.privacyTitle')}</span>
        </div>
        <span className="is-privacy-pop__ratio cn-numeric">
          {t('inputStats.trackedRatio', { tracked: trackedCount, total: apps.length })}
        </span>
        <button
          type="button"
          className="is-icon-btn"
          tabIndex={open ? 0 : -1}
          onClick={onClose}
          aria-label={t('common.close')}
        >
          <X size={13} strokeWidth={2} />
        </button>
      </div>

      <p className="is-privacy-pop__desc">{t('inputStats.privacyDesc')}</p>

      <div className="is-tile-grid">
        {apps.map((app) => {
          const isExcluded = app.excluded || excludedApps.includes(app.appId.toLowerCase());
          return (
            <button
              key={app.appId}
              type="button"
              className="is-app-tile"
              tabIndex={open ? 0 : -1}
              data-excluded={isExcluded}
              onClick={() => onToggleApp(app.appId)}
              title={`${app.appName} (${app.appId}) — ${
                isExcluded ? t('inputStats.clickToTrack') : t('inputStats.clickToExclude')
              }`}
            >
              <span className="is-app-tile__badge" aria-hidden="true">
                {isExcluded ? <Slash size={9} strokeWidth={2.5} /> : <Check size={9} strokeWidth={3} />}
              </span>
              {app.appIcon ? (
                <img
                  src={assetUrl(app.appIcon)}
                  alt=""
                  className="is-app-tile__img"
                  loading="lazy"
                />
              ) : (
                <span className="is-app-tile__mono">{appMonogram(app.appName)}</span>
              )}
              <span className="is-app-tile__name">{app.appName}</span>
            </button>
          );
        })}
      </div>

      <form className="is-privacy-add" onSubmit={submitCustom}>
        <input
          type="text"
          className="is-privacy-add__input"
          tabIndex={open ? 0 : -1}
          placeholder={t('inputStats.addExcludedPlaceholder')}
          value={customExe}
          onChange={(e) => setCustomExe(e.target.value)}
        />
        <button
          type="submit"
          className="is-privacy-add__btn"
          tabIndex={open ? 0 : -1}
          disabled={!customExe.trim()}
        >
          <Plus size={13} strokeWidth={2.2} />
          {t('inputStats.excludeBtn')}
        </button>
      </form>

      <label className="is-privacy-switch">
        <div>
          <span className="is-privacy-switch__title">{t('inputStats.ignoreRepeatTitle')}</span>
          <span className="is-privacy-switch__sub">{t('inputStats.ignoreRepeatSub')}</span>
        </div>
        <button
          type="button"
          role="switch"
          tabIndex={open ? 0 : -1}
          aria-checked={ignoreAutoRepeat}
          className="is-ios-switch"
          data-on={ignoreAutoRepeat}
          onClick={() => onToggleAutoRepeat(!ignoreAutoRepeat)}
        >
          <span className="is-ios-switch__knob" />
        </button>
      </label>
    </div>
  );
});
