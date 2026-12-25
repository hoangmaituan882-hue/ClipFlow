// 专注计时全局显示与偏好设置紧凑 Popover（Radix Popover：Esc / 点击外部自动关闭并还原焦点）。

import * as Popover from '@radix-ui/react-popover';
import { SlidersHorizontal, X } from 'lucide-react';
import { useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useSettings, useSettingsStore } from '@/lib/settings';
import type {
  FocusDisplayMode,
  FocusFullscreenPolicy,
  FocusSettings,
} from '@/lib/types/focus';
import { IconButton, Switch } from '@/ui/controls';
import { notify } from '@/ui/host';

const DEFAULT_FOCUS_SETTINGS: FocusSettings = {
  displayMode: 'auto',
  fullscreenPolicy: 'auto',
  clickThroughInFullscreen: true,
  defaultStaticPauseSecs: 300,
  soundEnabled: true,
};

const DISPLAY_MODES: readonly FocusDisplayMode[] = ['auto', 'floating', 'island', 'none'];
const FULLSCREEN_POLICIES: readonly FocusFullscreenPolicy[] = ['auto', 'always_on_top', 'hide'];
const STATIC_PAUSE_OPTIONS = [
  { secs: 180, key: 'focus.settings.static3m' },
  { secs: 300, key: 'focus.settings.static5m' },
  { secs: 600, key: 'focus.settings.static10m' },
  { secs: 0, key: 'focus.settings.staticOff' },
] as const;

function handleRadioKeyDown<T>(
  e: KeyboardEvent<HTMLButtonElement>,
  items: readonly T[],
  idx: number,
  isDisabled: boolean,
  onSelect: (value: T) => void,
) {
  if (
    isDisabled ||
    (e.key !== 'ArrowRight' && e.key !== 'ArrowDown' && e.key !== 'ArrowLeft' && e.key !== 'ArrowUp')
  ) {
    return;
  }
  e.preventDefault();
  const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
  const nextIdx = (idx + step + items.length) % items.length;
  onSelect(items[nextIdx]!);
  e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[nextIdx]?.focus();
}

export function FocusSettingsPopover() {
  const { t } = useTranslation();
  const settings = useSettings();
  const [open, setOpen] = useState(false);

  const prefs: FocusSettings = {
    ...DEFAULT_FOCUS_SETTINGS,
    ...settings?.focus,
  };
  const disabled = !settings;
  const fullscreenDisabled = disabled || prefs.displayMode === 'island' || prefs.displayMode === 'none';
  const clickThroughDisabled = fullscreenDisabled || prefs.fullscreenPolicy === 'hide';

  const displayActiveIdx = DISPLAY_MODES.indexOf(prefs.displayMode);
  const fullscreenActiveIdx = FULLSCREEN_POLICIES.indexOf(prefs.fullscreenPolicy);
  const staticPauseActiveIdx = STATIC_PAUSE_OPTIONS.findIndex((o) => o.secs === prefs.defaultStaticPauseSecs);

  const updateFocus = (patch: Partial<FocusSettings>) => {
    void useSettingsStore
      .getState()
      .update((draft) => {
        draft.focus = { ...DEFAULT_FOCUS_SETTINGS, ...draft.focus, ...patch };
      })
      .catch(notify.error);
  };

  const displayLabel = (mode: FocusDisplayMode) => {
    if (mode === 'floating') return t('focus.settings.displayFloating');
    if (mode === 'island') return t('focus.settings.displayIsland');
    if (mode === 'none') return t('focus.settings.displayNone');
    return t('focus.settings.displayAuto');
  };

  const fullscreenLabel = (policy: FocusFullscreenPolicy) => {
    if (policy === 'always_on_top') return t('focus.settings.fullscreenTop');
    if (policy === 'hide') return t('focus.settings.fullscreenHide');
    return t('focus.settings.fullscreenAuto');
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <IconButton
          icon={SlidersHorizontal}
          size="sm"
          label={t('focus.settings.title')}
          active={open}
        />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="cn-popover fc-prefs-pop"
          aria-label={t('focus.settings.title')}
          side="bottom"
          align="end"
          sideOffset={6}
          collisionPadding={10}
        >
          <div className="fc-prefs-pop__head">
            <span className="fc-prefs-pop__title">{t('focus.settings.title')}</span>
            <Popover.Close asChild>
              <IconButton icon={X} size="sm" label={t('common.close')} />
            </Popover.Close>
          </div>

          <div className="fc-prefs-pop__body">
            <div className="fc-prefs-pop__field">
              <span className="fc-prefs-pop__label">{t('focus.settings.displayMode')}</span>
              <div className="fc-pill-group fc-pill-group--fill" role="radiogroup" aria-label={t('focus.settings.displayMode')}>
                {DISPLAY_MODES.map((mode, idx) => {
                  const checked = prefs.displayMode === mode;
                  const focusable = displayActiveIdx === -1 ? idx === 0 : checked;
                  return (
                    <button
                      key={mode}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      tabIndex={disabled ? -1 : focusable ? 0 : -1}
                      disabled={disabled}
                      className="fc-mini-pill"
                      data-active={checked || undefined}
                      onKeyDown={(e) =>
                        handleRadioKeyDown(e, DISPLAY_MODES, idx, disabled, (next) =>
                          updateFocus({ displayMode: next }),
                        )
                      }
                      onClick={() => updateFocus({ displayMode: mode })}
                    >
                      {displayLabel(mode)}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="fc-prefs-pop__field" data-disabled={fullscreenDisabled || undefined}>
              <span className="fc-prefs-pop__label">{t('focus.settings.fullscreenPolicy')}</span>
              <div className="fc-pill-group fc-pill-group--fill" role="radiogroup" aria-label={t('focus.settings.fullscreenPolicy')}>
                {FULLSCREEN_POLICIES.map((policy, idx) => {
                  const checked = prefs.fullscreenPolicy === policy;
                  const focusable = fullscreenActiveIdx === -1 ? idx === 0 : checked;
                  return (
                    <button
                      key={policy}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      tabIndex={fullscreenDisabled ? -1 : focusable ? 0 : -1}
                      disabled={fullscreenDisabled}
                      className="fc-mini-pill"
                      data-active={checked || undefined}
                      onKeyDown={(e) =>
                        handleRadioKeyDown(e, FULLSCREEN_POLICIES, idx, fullscreenDisabled, (next) =>
                          updateFocus({ fullscreenPolicy: next }),
                        )
                      }
                      onClick={() => updateFocus({ fullscreenPolicy: policy })}
                    >
                      {fullscreenLabel(policy)}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="fc-prefs-pop__toggle" data-disabled={clickThroughDisabled || undefined}>
              <span className="fc-prefs-pop__label">{t('focus.settings.clickThrough')}</span>
              <Switch
                size="sm"
                checked={prefs.clickThroughInFullscreen}
                disabled={clickThroughDisabled}
                label={t('focus.settings.clickThrough')}
                onChange={(checked) => updateFocus({ clickThroughInFullscreen: checked })}
              />
            </div>

            <div className="fc-prefs-pop__field">
              <span className="fc-prefs-pop__label">{t('focus.settings.staticPause')}</span>
              <div className="fc-pill-group fc-pill-group--fill" role="radiogroup" aria-label={t('focus.settings.staticPause')}>
                {STATIC_PAUSE_OPTIONS.map((opt, idx) => {
                  const checked = prefs.defaultStaticPauseSecs === opt.secs;
                  const focusable = staticPauseActiveIdx === -1 ? idx === 0 : checked;
                  return (
                    <button
                      key={opt.secs}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      tabIndex={disabled ? -1 : focusable ? 0 : -1}
                      disabled={disabled}
                      className="fc-mini-pill cn-numeric"
                      data-active={checked || undefined}
                      onKeyDown={(e) =>
                        handleRadioKeyDown(e, STATIC_PAUSE_OPTIONS, idx, disabled, (next) =>
                          updateFocus({ defaultStaticPauseSecs: next.secs }),
                        )
                      }
                      onClick={() => updateFocus({ defaultStaticPauseSecs: opt.secs })}
                    >
                      {t(opt.key)}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="fc-prefs-pop__toggle">
              <span className="fc-prefs-pop__label">{t('focus.settings.soundEnabled')}</span>
              <Switch
                size="sm"
                checked={prefs.soundEnabled}
                disabled={disabled}
                label={t('focus.settings.soundEnabled')}
                onChange={(checked) => updateFocus({ soundEnabled: checked })}
              />
            </div>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
