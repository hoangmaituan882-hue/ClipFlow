// 设置页：开发者实验室与动效实时调参面板（按需懒加载，不拉入 island.css）。

import { RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { broadcast } from '@/lib/events';
import { useMotionStore } from '@/lib/motion';
import type { Settings } from '@/lib/types';
import { Button, Segmented, Switch } from '@/ui/controls';
import { MotionTuningPanel } from '@/ui/MotionTuningPanel';

import { requestIslandDeveloperTab } from '../islandDevFlag';
import { Group, Row } from '../settingsParts';

export default function DeveloperSettingsSection({
  settings,
  set,
}: {
  settings: Settings;
  set: (mutate: (d: Settings) => void) => void;
}) {
  const { t } = useTranslation();
  const { devPanelEnabled, playbackRate, setDevPanelEnabled, setPanelExpanded, setPlaybackRate, resetAll } = useMotionStore();
  const islandDevMode = Boolean(settings.island.developerMode);
  return (
    <>
      <Group id="developer" title={t('settings.section.developer')} note={t('settings.developer.note')}>
        <Row title={t('settings.developer.islandLab')} desc={t('settings.developer.islandLabDesc')}>
          {islandDevMode && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                requestIslandDeveloperTab();
                void broadcast('navigate', 'island').catch(() => undefined);
              }}
            >
              {t('settings.developer.openIslandLab')}
            </Button>
          )}
          <Switch
            checked={islandDevMode}
            onChange={(v) => set((d) => void (d.island.developerMode = v))}
          />
        </Row>
        <Row title={t('settings.developer.floatingPanel')} desc={t('settings.developer.floatingPanelDesc')}>
          {devPanelEnabled && (
            <Button size="sm" variant="secondary" onClick={() => setPanelExpanded(true)}>
              {t('settings.developer.openFloating')}
            </Button>
          )}
          <Switch checked={devPanelEnabled} onChange={setDevPanelEnabled} />
        </Row>
        <Row title={t('settings.developer.playbackSpeed')} desc={t('settings.developer.playbackSpeedDesc')}>
          <Segmented
            value={String(playbackRate) as '1' | '0.25'}
            options={[
              { value: '1', label: '1×' },
              { value: '0.25', label: '0.25×' },
            ]}
            onChange={(v) => setPlaybackRate(v === '0.25' ? 0.25 : 1)}
          />
          <Button size="sm" variant="ghost" icon={RotateCcw} onClick={resetAll}>
            {t('settings.developer.resetAll')}
          </Button>
        </Row>
      </Group>
      <Group id="developer" title={t('settings.developer.liveTuningGroup')}>
        <MotionTuningPanel embedded />
      </Group>
    </>
  );
}

