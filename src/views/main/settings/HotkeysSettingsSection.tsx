// 设置页：全局快捷键总览与录制面板（按需懒加载）。

import { useTranslation } from 'react-i18next';

import { system } from '@/lib/ipc/system';
import type { HotkeyAction, HotkeyStatus, Settings } from '@/lib/types';
import { notify } from '@/ui/host';

import { HotkeyStudioPanel } from '../HotkeyStudioPanel';
import { Group } from '../settingsParts';

export default function HotkeysSettingsSection({
  settings,
  set,
  hotkeysData,
  setHotkey,
}: {
  settings: Settings;
  set: (mutate: (d: Settings) => void) => void;
  hotkeysData?: HotkeyStatus[];
  setHotkey: (action: HotkeyAction, accel: string) => void;
}) {
  const { t } = useTranslation();
  const hotkeys = { data: hotkeysData };

  return (
    <>
    <Group id="hotkeys" title={t('settings.section.hotkeys')} note={t('settings.hotkeys.note')}>
      <HotkeyStudioPanel
        settings={settings}
        statuses={hotkeys.data ?? []}
        onChangeHotkey={setHotkey}
        onResetDefaults={() =>
          void system
            .defaultHotkeys()
            .then((defaults) =>
              set(
                (d) =>
                  void (d.hotkeys = {
                    ...d.hotkeys,
                    ...defaults,
                    ai: d.hotkeys.ai,
                    pinClipboard: d.hotkeys.pinClipboard,
                    inputTranslate: d.hotkeys.inputTranslate,
                  }),
              ),
            )
            .catch(notify.error)
        }
      />
    </Group>
    </>
  );
}
