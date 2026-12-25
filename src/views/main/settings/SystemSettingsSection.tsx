// 设置页：外观、存储、更新与关于分组（按需懒加载）。

import { ExternalLink } from 'lucide-react';
import { useContext } from 'react';
import { useTranslation } from 'react-i18next';

import { relativeTime } from '@/lib/format';
import { update as updater } from '@/lib/ipc/clipboard';
import { system } from '@/lib/ipc/system';
import { currentVisuals } from '@/lib/theme';
import type { AppInfo, Settings, UpdateStatus } from '@/lib/types';
import { BrandMark } from '@/ui/BrandMark';
import { Button, Segmented, Select, Switch } from '@/ui/controls';
import { notify } from '@/ui/host';

import { Group, Row, SettingsSectionContext } from '../settingsParts';
import { StorageOverviewPanel } from '../StorageOverviewPanel';
import { WHATS_NEW_RELEASE } from '../whatsNewData';

export default function SystemSettingsSection({
  settings,
  set,
  infoData,
  upd,
  openUpdateDialog,
  onOpenWhatsNew,
}: {
  settings: Settings;
  set: (mutate: (d: Settings) => void) => void;
  infoData?: AppInfo;
  upd?: UpdateStatus;
  openUpdateDialog: () => void;
  onOpenWhatsNew?: () => void;
}) {
  const { t } = useTranslation();
  const info = { data: infoData };
  const visuals = currentVisuals();
  const currentSection = useContext(SettingsSectionContext);
  const showStorage = !currentSection || currentSection === 'storage';

  return (
    <>
    <Group
      id="appearance"
      title={t('settings.section.appearance')}
      note={
        visuals?.micaSupported === false
          ? t('settings.appearance.micaUnsupported')
          : visuals && !visuals.transparencyEnabled
            ? t('settings.appearance.transparencyOff')
            : visuals?.powerSaver
              ? t('settings.appearance.powerSaver')
              : undefined
      }
    >
      <Row title={t('settings.appearance.theme')}>
        <Segmented
          value={settings.appearance.theme}
          options={[
            { value: 'system', label: t('settings.appearance.system') },
            { value: 'light', label: t('settings.appearance.light') },
            { value: 'dark', label: t('settings.appearance.dark') },
          ]}
          onChange={(v) => set((d) => void (d.appearance.theme = v))}
        />
      </Row>
      <Row title={t('settings.appearance.glass')} desc={t('settings.appearance.glassDesc')}>
        <div style={visuals?.micaSupported === false ? { opacity: 0.45, pointerEvents: 'none' } : undefined}>
          <Segmented
            value={settings.appearance.glassEffect}
            options={[
              { value: 'auto', label: t('settings.appearance.auto') },
              { value: 'on', label: t('settings.appearance.on') },
              { value: 'off', label: t('settings.appearance.off') },
            ]}
            onChange={(v) => set((d) => void (d.appearance.glassEffect = v))}
          />
        </div>
      </Row>
    </Group>

    {showStorage && <StorageOverviewPanel settings={settings} set={set} infoData={infoData} />}
    <Group id="update" title={t('settings.section.update')}>
      <Row
        title={t('update.current', { version: upd?.current ?? info.data?.version ?? '' })}
        desc={
          upd?.error ? (
            <span className="set-row__error">{upd.error}</span>
          ) : upd?.available ? (
            t('update.found', { version: upd.available.version })
          ) : upd?.lastCheck ? (
            t('update.latest', { time: relativeTime(upd.lastCheck) })
          ) : (
            t('update.never')
          )
        }
      >
        {upd?.available && (
          <Button size="sm" variant="primary" onClick={openUpdateDialog}>
            {t('update.view')}
          </Button>
        )}
        <Button
          size="sm"
          loading={upd?.checking}
          onClick={() =>
            void updater
              .check()
              .then((s) => {
                if (s.available) openUpdateDialog();
                else if (!s.error) notify.success(t('update.upToDate'));
              })
              .catch(notify.error)
          }
        >
          {t('update.check')}
        </Button>
      </Row>
      {onOpenWhatsNew && (
        <Row
          title={t('update.whatsNew')}
          desc={t('update.whatsNewDesc', { version: WHATS_NEW_RELEASE.version })}
        >
          <Button size="sm" onClick={onOpenWhatsNew}>
            {t('update.whatsNewOpen')}
          </Button>
        </Row>
      )}
      <Row title={t('update.auto')} desc={t('update.autoDesc')}>
        <Switch checked={settings.update.autoCheck} onChange={(v) => set((d) => void (d.update.autoCheck = v))} />
      </Row>
      <Row title={t('update.channel')} desc={t('update.channelDesc')}>
        <Select
          value={settings.update.channel}
          options={[
            { value: 'cn', label: t('update.channelCn') },
            { value: 'global', label: t('update.channelGlobal') },
          ]}
          onChange={(v) => set((d) => void (d.update.channel = v))}
        />
      </Row>
      <Row title={t('update.github')} desc={t('update.githubDesc')}>
        <Button size="sm" onClick={() => void system.openUrl('https://github.com/hoangmaituan882-hue/ClipFlow').catch(notify.error)}>
          <ExternalLink size={14} strokeWidth={1.75} />
          {t('update.githubOpen')}
        </Button>
      </Row>
    </Group>
    <Group id="about" title={t('settings.section.about')} note={t('settings.about.privacy')}>
      <div className="about">
        <span className="about__logo">
          <BrandMark size={38} />
        </span>
        <div>
          <div style={{ font: 'var(--cn-text-title-2)' }}>ClipFlow</div>
          <div className="set-row__desc">
            {t('settings.about.version', { version: info.data?.version ?? '' })} · {t('settings.about.tagline')}
          </div>
        </div>
      </div>
      <Row title={t('settings.about.credits')} desc="Tauri · React · xcap · RapidOCR · SQLite · Lucide · Radix UI" />
      <Row title={t('settings.about.quit')}>
        <Button size="sm" onClick={() => void system.quit()}>
          {t('settings.about.quitButton')}
        </Button>
      </Row>
    </Group>
    </>
  );
}
