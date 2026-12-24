// 设置页：灵动岛与键鼠统计设置分组（按需懒加载）。

import { useQueryClient } from '@tanstack/react-query';
import { ExternalLink, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { broadcast } from '@/lib/events';
import { inputStats } from '@/lib/ipc/workspace';
import type { HardwareFinish, KeyboardLayoutPreset, MouseShapePreset, Settings } from '@/lib/types';
import { Button, Segmented, Select, Slider, Switch, TextField } from '@/ui/controls';
import { confirmDialog, notify } from '@/ui/host';
import { InputHardwareSettingsPanel } from '@/views/input-stats/InputHardwareSettingsPanel';

import { Group, Row } from '../settingsParts';

export default function IslandInputSettingsSection({
  settings,
  set,
}: {
  settings: Settings;
  set: (mutate: (d: Settings) => void) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  return (
    <>
    <Group id="island" title={t('settings.section.island')} note={t('settings.island.note')}>
      <Row title={t('settings.island.openStudio')} desc={t('settings.island.openStudioDesc')}>
        <Button size="sm" icon={ExternalLink} onClick={() => void broadcast('navigate', 'island')}>
          {t('settings.island.openStudioBtn')}
        </Button>
      </Row>
      <Row title={t('settings.island.enabled')} desc={t('settings.island.enabledDesc')}>
        <Switch
          checked={settings.island?.enabled ?? true}
          onChange={(v) => set((d) => void (d.island.enabled = v))}
          label={t('settings.island.enabled')}
        />
      </Row>
      <Row title={t('settings.island.hideInFullscreen')} desc={t('settings.island.hideInFullscreenDesc')}>
        <Switch
          checked={settings.island?.hideInFullscreen ?? true}
          onChange={(v) => set((d) => void (d.island.hideInFullscreen = v))}
          label={t('settings.island.hideInFullscreen')}
        />
      </Row>
      <Row title={t('settings.island.mondayFirst')}>
        <Switch
          checked={settings.island?.mondayFirst ?? true}
          onChange={(v) => set((d) => void (d.island.mondayFirst = v))}
          label={t('settings.island.mondayFirst')}
        />
      </Row>
    </Group>
    <Group id="inputStats" title={t('settings.section.inputStats')} note={t('settings.inputStats.note')}>
      <InputHardwareSettingsPanel settings={settings} set={set} />
      <Row
        title={t('settings.inputStats.autoAdaptHardware')}
        desc={t('settings.inputStats.autoAdaptHardwareDesc')}
      >
        <Switch
          checked={settings.inputStats?.autoAdaptHardware ?? true}
          onChange={(v) => set((d) => void (d.inputStats.autoAdaptHardware = v))}
          label={t('settings.inputStats.autoAdaptHardware')}
        />
      </Row>
      <Row
        title={t('settings.inputStats.keyboardLayout')}
        desc={t('settings.inputStats.keyboardLayoutDesc')}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          <Segmented
            value={(settings.inputStats?.keyboardLayout ?? 'tkl87') as KeyboardLayoutPreset}
            options={[
              { value: 'tkl87' as KeyboardLayoutPreset, label: t('settings.inputStats.layoutTkl87') },
              { value: 'compact75' as KeyboardLayoutPreset, label: t('settings.inputStats.layoutCompact75') },
              { value: 'compact65' as KeyboardLayoutPreset, label: t('settings.inputStats.layoutCompact65') },
              { value: 'full104' as KeyboardLayoutPreset, label: t('settings.inputStats.layoutFull104') },
            ]}
            onChange={(v) => set((d) => void (d.inputStats.keyboardLayout = v))}
          />
          <div className="hw3d-swatches" role="radiogroup" aria-label={t('settings.inputStats.keyboardFinish')}>
            {(['silver', 'obsidian', 'frost', 'cobalt'] as HardwareFinish[]).map((fin) => (
              <button
                key={fin}
                type="button"
                className={`hw3d-swatch hw3d-swatch--${fin}`}
                data-selected={(settings.inputStats?.keyboardFinish ?? 'silver') === fin}
                title={t(`settings.inputStats.finish.${fin}`)}
                aria-label={t(`settings.inputStats.finish.${fin}`)}
                onClick={() => set((d) => void (d.inputStats.keyboardFinish = fin))}
              />
            ))}
          </div>
        </div>
      </Row>
      <Row
        title={t('settings.inputStats.mouseShape')}
        desc={t('settings.inputStats.mouseShapeDesc')}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          <Segmented
            value={(settings.inputStats?.mouseShape ?? 'symmetrical') as MouseShapePreset}
            options={[
              { value: 'symmetrical' as MouseShapePreset, label: t('settings.inputStats.shapeSymmetrical') },
              { value: 'ergonomic' as MouseShapePreset, label: t('settings.inputStats.shapeErgonomic') },
              { value: 'compact' as MouseShapePreset, label: t('settings.inputStats.shapeCompact') },
            ]}
            onChange={(v) => set((d) => void (d.inputStats.mouseShape = v))}
          />
          <div className="hw3d-swatches" role="radiogroup" aria-label={t('settings.inputStats.mouseFinish')}>
            {(['obsidian', 'frost', 'silver', 'cobalt'] as HardwareFinish[]).map((fin) => (
              <button
                key={fin}
                type="button"
                className={`hw3d-swatch hw3d-swatch--${fin}`}
                data-selected={(settings.inputStats?.mouseFinish ?? 'obsidian') === fin}
                title={t(`settings.inputStats.finish.${fin}`)}
                aria-label={t(`settings.inputStats.finish.${fin}`)}
                onClick={() => set((d) => void (d.inputStats.mouseFinish = fin))}
              />
            ))}
          </div>
        </div>
      </Row>
      <Row title={t('settings.inputStats.enabled')} desc={t('settings.inputStats.enabledDesc')}>
        <Switch
          checked={settings.inputStats?.enabled ?? true}
          onChange={(v) => set((d) => void (d.inputStats.enabled = v))}
          label={t('settings.inputStats.enabled')}
        />
      </Row>
      <Row
        title={t('settings.inputStats.ignoreAutoRepeat')}
        desc={t('settings.inputStats.ignoreAutoRepeatDesc')}
      >
        <Switch
          checked={settings.inputStats?.ignoreAutoRepeat ?? true}
          onChange={(v) => set((d) => void (d.inputStats.ignoreAutoRepeat = v))}
          label={t('settings.inputStats.ignoreAutoRepeat')}
        />
      </Row>
      <Row title={t('settings.inputStats.mouseDpi')} desc={t('settings.inputStats.mouseDpiDesc')}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          <Slider
            min={400}
            max={3200}
            step={100}
            value={Math.min(3200, Math.max(400, settings.inputStats?.mouseDpi ?? 800))}
            onChange={(v) => set((d) => void (d.inputStats.mouseDpi = v))}
            label={t('settings.inputStats.mouseDpi')}
          />
          <span className="set-row__value cn-numeric" style={{ minWidth: 64, textAlign: 'right' }}>
            {settings.inputStats?.mouseDpi ?? 800} DPI
          </span>
          <Segmented
            value={String(settings.inputStats?.mouseDpi ?? 800)}
            options={['400', '800', '1600', '3200'].map((dpi) => ({
              value: dpi,
              label: dpi,
            }))}
            onChange={(v) => set((d) => void (d.inputStats.mouseDpi = Number(v)))}
          />
        </div>
      </Row>
      <Row title={t('settings.inputStats.dailyKeyGoal')} desc={t('settings.inputStats.dailyKeyGoalDesc')}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Slider
            min={1000}
            max={30000}
            step={1000}
            value={Math.min(30000, Math.max(1000, settings.inputStats?.dailyKeyGoal ?? 8000))}
            onChange={(v) => set((d) => void (d.inputStats.dailyKeyGoal = v))}
            label={t('settings.inputStats.dailyKeyGoal')}
          />
          <span className="set-row__value cn-numeric" style={{ minWidth: 64, textAlign: 'right' }}>
            {(settings.inputStats?.dailyKeyGoal ?? 8000).toLocaleString()}
          </span>
        </div>
      </Row>
      <Row title={t('settings.inputStats.excludedApps')} desc={t('settings.inputStats.excludedAppsDesc')}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          <TextField
            key={(settings.inputStats?.excludedApps ?? []).join(',')}
            defaultValue={(settings.inputStats?.excludedApps ?? []).join(', ')}
            placeholder="1password.exe, bitwarden.exe, keepass.exe"
            style={{ width: 280 }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') {
                e.currentTarget.blur();
              }
            }}
            onBlur={(e) =>
              set((d) => {
                const unique = Array.from(
                  new Set(
                    e.target.value
                      .split(/[,，\s]+/)
                      .map((s) => s.trim().toLowerCase())
                      .filter(Boolean),
                  ),
                );
                d.inputStats.excludedApps = unique;
              })
            }
          />
          <Button
            size="sm"
            variant="ghost"
            icon={RotateCcw}
            onClick={() =>
              set((d) => {
                d.inputStats.excludedApps = [
                  '1password.exe',
                  'bitwarden.exe',
                  'keepass.exe',
                  'keepassxc.exe',
                  'enpass.exe',
                  'lastpass.exe',
                ];
              })
            }
          >
            {t('settings.inputStats.restoreDefaults')}
          </Button>
        </div>
      </Row>
      <Row title={t('settings.inputStats.retention')} desc={t('settings.inputStats.retentionDesc')}>
        <Select
          value={String(settings.inputStats?.retentionDays ?? 0)}
          width={140}
          options={['0', '30', '90', '180', '365'].map((v) => ({
            value: v,
            label:
              v === '0'
                ? t('settings.clipboard.forever')
                : t('settings.clipboard.days', { count: Number(v) }),
          }))}
          onChange={(v) => set((d) => void (d.inputStats.retentionDays = Number(v)))}
        />
      </Row>
      <Row title={t('settings.inputStats.clearData')} desc={t('settings.inputStats.clearDataDesc')}>
        <Button
          size="sm"
          variant="danger"
          onClick={async () => {
            const ok = await confirmDialog({
              title: t('inputStats.clearConfirmTitle'),
              body: t('inputStats.clearConfirmDesc'),
              confirmLabel: t('inputStats.clearConfirmBtn'),
              danger: true,
            });
            if (!ok) return;
            try {
              await inputStats.clear();
              await qc.invalidateQueries({ queryKey: ['input-stats-report'] });
              await qc.invalidateQueries({ queryKey: ['input-stats-today'] });
              notify.success(t('inputStats.clearDone'));
            } catch (err) {
              notify.error(err);
            }
          }}
        >
          {t('inputStats.clearConfirmBtn')}
        </Button>
      </Row>
    </Group>
    </>
  );
}
