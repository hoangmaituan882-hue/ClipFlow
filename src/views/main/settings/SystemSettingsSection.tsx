// 设置页：外观、存储、更新与关于分组（按需懒加载）。

import { ExternalLink, FolderOpen } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { formatBytes, relativeTime } from '@/lib/format';
import { update as updater } from '@/lib/ipc/clipboard';
import { system } from '@/lib/ipc/system';
import { isMac } from '@/lib/platform';
import { useSettingsStore } from '@/lib/settings';
import { currentVisuals } from '@/lib/theme';
import type { AppInfo, Settings, UpdateStatus } from '@/lib/types';
import { BrandMark } from '@/ui/BrandMark';
import { Button, Segmented, Select, Switch } from '@/ui/controls';
import { confirmDialog, notify } from '@/ui/host';

import { Group, Row } from '../settingsParts';
import { StorageCleanRows } from '../StorageClean';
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

  /** 换数据位置：选文件夹 → 确认 → 应用重启，启动时把数据搬过去 */
  const changeDataDir = async (toDefault: boolean) => {
    const dir = toDefault ? null : await system.pickDirectory().catch(() => null);
    if (!toDefault && !dir) return;
    const shown = toDefault
      ? (info.data?.defaultDataDir ?? '')
      : `${dir!.replace(/[\\/]+$/, '')}${isMac ? '/' : '\\'}ClipFlow`;
    const ok = await confirmDialog({
      title: t('settings.storage.moveTitle', { path: /[\\/]ClipFlow$/.test(dir ?? '') ? dir : shown }),
      body: t('settings.storage.moveBody'),
      confirmLabel: t('settings.storage.moveConfirm'),
    });
    if (!ok) return;
    system.changeDataDir(dir).catch(notify.error);
  };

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

    <Group id="storage" title={t('settings.section.storage')}>
      <Row
        title={t('settings.storage.dataDir')}
        desc={
          <>
            <span className="cn-selectable">{info.data?.dataDir}</span>
            {info.data?.relocateError && <span className="set-row__error"> · {t('settings.storage.moveFailed', { reason: info.data.relocateError })}</span>}
          </>
        }
      >
        <Button size="sm" icon={FolderOpen} onClick={() => void system.openFolder('data')}>
          {t('common.open')}
        </Button>
        <Button size="sm" onClick={() => void changeDataDir(false)}>
          {t('settings.storage.move')}
        </Button>
        {info.data && info.data.dataDir !== info.data.defaultDataDir && (
          <Button size="sm" variant="ghost" onClick={() => void changeDataDir(true)}>
            {t('settings.storage.moveBack')}
          </Button>
        )}
      </Row>
      <Row title={t('settings.storage.used')}>
        <span className="set-row__value">{info.data ? formatBytes(info.data.dataBytes) : '…'}</span>
      </Row>
      <StorageCleanRows settings={settings} set={set} />
      <Row title={t('settings.storage.logs')} desc={t('settings.storage.logsDesc')}>
        <Button size="sm" icon={FolderOpen} onClick={() => void system.openFolder('logs')}>
          {t('common.open')}
        </Button>
      </Row>
      <Row title={t('settings.storage.reset')} desc={t('settings.storage.resetDesc')}>
        <Button
          size="sm"
          onClick={() =>
            void confirmDialog({ title: t('settings.storage.resetTitle'), confirmLabel: t('settings.storage.reset'), danger: true }).then((ok) => {
              if (!ok) return;
              system
                .resetSettings()
                .then((next) => useSettingsStore.setState({ settings: next }))
                .catch(notify.error);
            })
          }
        >
          {t('settings.storage.reset')}
        </Button>
      </Row>
    </Group>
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
