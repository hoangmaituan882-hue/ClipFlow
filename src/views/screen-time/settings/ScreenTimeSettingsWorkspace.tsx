// 内嵌兜底视图（正常入口已统一唤起独立设置窗口 `screen-time-settings`）：
// 若有历史深链落到主工作台 `tab === 'settings'`，复用同一套可视化设置面板，并提供一键弹出独立窗口按钮。

import './screen-time-settings.css';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { useSettings, useSettingsStore } from '@/lib/settings';
import type { PulseCollectConfig, Settings } from '@/lib/types';
import { Button } from '@/ui/controls';
import { notify } from '@/ui/overlays';

import { useScreenTime } from '../useScreenTimeState';
import { ScreenTimeAiSettings } from './ScreenTimeAiSettings';
import {
  FocusIslandSettingsSection,
  PrivacySettingsSection,
  RecordingSettingsSection,
  TelemetrySettingsSection,
} from './SettingsVisualSections';

const DEFAULT_PULSE_CONFIG: PulseCollectConfig = {
  enabled: true,
  activity: true,
  idle: true,
  cpuMem: true,
  gpuVram: true,
  netDisk: true,
  audioOut: true,
  audioIn: false,
  media: true,
  batteryPower: true,
};

export function ScreenTimeSettingsWorkspace() {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const qc = useQueryClient();
  const settings = useSettings();
  const updateSettings = useSettingsStore((s) => s.update);

  const pulseConfigQuery = useQuery({
    queryKey: ['sr-pulse-config'],
    queryFn: () => screenRecord.pulseConfigGet(),
    enabled: st.settingsSection === 'recording',
  });

  if (st.settingsSection === 'ai') {
    return (
      <div className="sts-win sts-win--embedded">
        <div className="sts-content" style={{ width: '100%' }}>
          <ScreenTimeAiSettings />
        </div>
      </div>
    );
  }

  const sr = settings?.screenRecord;
  if (!settings || !sr) return null;

  const pulse = pulseConfigQuery.data ?? DEFAULT_PULSE_CONFIG;
  const isRecording = Boolean(sr.enabled && sr.captureEnabled && !st.capturePaused);

  const mutate = (fn: (draft: Settings) => void) => {
    void updateSettings(fn).catch(notify.error);
  };

  const handleToggleRecording = async () => {
    try {
      if (isRecording) {
        await updateSettings((d) => {
          d.screenRecord.captureEnabled = false;
        });
      } else if (sr.enabled && sr.captureEnabled && st.capturePaused) {
        await screenRecord.setPaused(false);
      } else {
        await updateSettings((d) => {
          d.screenRecord.enabled = true;
          d.screenRecord.captureEnabled = true;
        });
        await screenRecord.setPaused(false);
      }
    } catch (err) {
      notify.error(err);
    }
  };

  const updatePulse = async (patch: Partial<PulseCollectConfig>) => {
    qc.setQueryData<PulseCollectConfig>(['sr-pulse-config'], (prev) => ({
      ...(prev ?? pulse),
      ...patch,
    }));
    try {
      const saved = await screenRecord.pulseConfigSet(patch);
      qc.setQueryData(['sr-pulse-config'], saved);
    } catch (err) {
      notify.error(err);
      void qc.invalidateQueries({ queryKey: ['sr-pulse-config'] });
    }
  };

  return (
    <div className="sts-win sts-win--embedded">
      <div className="sts-content" style={{ width: '100%', paddingBottom: 24 }}>
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button
            variant="secondary"
            size="sm"
            icon={ExternalLink}
            onClick={() => void screenRecord.openSettingsWindow('recording')}
          >
            {isZh ? '在独立设置窗口打开' : 'Open Settings Window'}
          </Button>
        </div>

        <RecordingSettingsSection
          settings={settings}
          isRecording={isRecording}
          onMutate={mutate}
          onToggleRecording={handleToggleRecording}
        />

        <FocusIslandSettingsSection
          settings={settings}
          sidebarSummary={st.sidebarSummary}
          liveTick={st.liveTick}
          onMutate={mutate}
        />

        <PrivacySettingsSection
          settings={settings}
          privacyBlur={st.privacyBlur}
          onMutate={mutate}
          onTogglePrivacyBlur={st.togglePrivacyBlur}
        />

        <TelemetrySettingsSection pulse={pulse} onUpdatePulse={updatePulse} />
      </div>
    </div>
  );
}
