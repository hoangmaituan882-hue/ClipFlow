// 设置页：剪贴板历史、灵动悬浮球、验证码自动清理与邮箱验证码分组（按需懒加载）。

import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { clipboard } from '@/lib/ipc/clipboard';
import { system } from '@/lib/ipc/system';
import { isMac } from '@/lib/platform';
import type { Permissions, Settings } from '@/lib/types';
import { Button, Segmented, Select, Switch, TextField } from '@/ui/controls';
import { confirmDialog, notify } from '@/ui/host';
import { ORB_COLORS, WaterOrb } from '@/views/clipboard-panel/WaterOrb';
import '@/views/clipboard-panel/orb.css';

import { MailCodesRows } from '../MailCodesSettings';
import { Group, Row } from '../settingsParts';

/** 验证码保留时间的预设（秒）；0 = 不删 */
const OTP_EXPIRE_PRESETS = ['30', '60', '300', '0'];

export default function ClipboardSettingsSection({
  settings,
  set,
  permsData,
}: {
  settings: Settings;
  set: (mutate: (d: Settings) => void) => void;
  permsData?: Permissions;
}) {
  const { t } = useTranslation();
  const [otpCustom, setOtpCustom] = useState(false);
  const perms = { data: permsData };
  const cb = settings.clipboard;
  const smartModels = settings.ai.providers
    .filter((p) => p.enabled)
    .flatMap((p) => p.models.map((m) => ({ value: `${p.id}/${m}`, label: `${p.name} · ${m}` })));
  const otpExpireMode =
    otpCustom || !OTP_EXPIRE_PRESETS.includes(String(cb.otpExpireSecs)) ? 'custom' : String(cb.otpExpireSecs);

  return (
    <>
    <Group id="clipboard" title={t('settings.section.clipboard')} note={t('settings.clipboard.privacyNote')}>
      <Row title={t('settings.clipboard.enabled')}>
        <Switch checked={cb.enabled} onChange={(v) => set((d) => void (d.clipboard.enabled = v))} />
      </Row>
      <Row title={t('settings.clipboard.panelStyle')}>
        <Segmented
          value={cb.panelStyle}
          options={[
            { value: 'bottom', label: t('settings.clipboard.bottom') },
            { value: 'yabbistir', label: t('settings.clipboard.yabbistir') },
            { value: 'vertical', label: t('settings.clipboard.vertical') },
          ]}
          onChange={(v) => set((d) => void (d.clipboard.panelStyle = v))}
        />
      </Row>
      {cb.panelStyle === 'bottom' && (
        <Row title={t('settings.clipboard.docked')} desc={t('settings.clipboard.dockedDesc')}>
          <Switch checked={cb.panelDocked} onChange={(v) => set((d) => void (d.clipboard.panelDocked = v))} />
        </Row>
      )}
      {cb.panelStyle === 'bottom' && (
        <Row
          title={t(isMac ? 'settings.clipboard.overDock' : 'settings.clipboard.overTaskbar')}
          desc={t(isMac ? 'settings.clipboard.overDockDesc' : 'settings.clipboard.overTaskbarDesc')}
        >
          <Switch checked={cb.panelOverDock} onChange={(v) => set((d) => void (d.clipboard.panelOverDock = v))} />
        </Row>
      )}
      <Row title={t('settings.clipboard.animation')} desc={t('settings.clipboard.animationDesc')}>
        <Switch checked={cb.panelAnimation} onChange={(v) => set((d) => void (d.clipboard.panelAnimation = v))} />
      </Row>
      <Row title={t('settings.clipboard.memoryMode')} desc={t('settings.clipboard.memoryModeDesc')}>
        <Select
          value={cb.panelMemoryMode ?? 'idle_5m'}
          options={[
            { value: 'idle_5m', label: t('settings.clipboard.memoryModeOpt.idle5m') },
            { value: 'release_on_close', label: t('settings.clipboard.memoryModeOpt.releaseOnClose') },
            { value: 'keep_alive', label: t('settings.clipboard.memoryModeOpt.keepAlive') },
          ]}
          onChange={(v) => set((d) => void (d.clipboard.panelMemoryMode = v))}
        />
      </Row>
      {cb.panelStyle !== 'yabbistir' && (
        <Row title={t('settings.clipboard.peekSize')} desc={t('settings.clipboard.peekSizeDesc')}>
          <Segmented
            value={cb.peekSize ?? 'medium'}
            options={(['small', 'medium', 'large'] as const).map((v) => ({ value: v, label: t(`settings.clipboard.size.${v}`) }))}
            onChange={(v) => set((d) => void (d.clipboard.peekSize = v))}
          />
        </Row>
      )}
      {cb.panelStyle === 'bottom' && (
        <Row title={t('settings.clipboard.scrollFeel')} desc={t('settings.clipboard.scrollFeelDesc')}>
          <Segmented
            value={cb.scrollFeel ?? 'smooth'}
            options={(['smooth', 'classic'] as const).map((v) => ({ value: v, label: t(`settings.clipboard.scroll.${v}`) }))}
            onChange={(v) => set((d) => void (d.clipboard.scrollFeel = v))}
          />
        </Row>
      )}
      <Row title={t('settings.clipboard.blur')} desc={t('settings.clipboard.blurDesc')}>
        <Switch checked={cb.panelBlur} onChange={(v) => set((d) => void (d.clipboard.panelBlur = v))} />
      </Row>
      <Row title={t('settings.clipboard.orbColor')} desc={t('settings.clipboard.orbColorDesc')}>
        <div className="orb-picker" role="radiogroup">
          {ORB_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={(cb.orbColor || 'ocean') === c}
              className="orb-picker__item"
              title={t(`settings.clipboard.orb.${c}`)}
              onClick={() => set((d) => void (d.clipboard.orbColor = c))}
            >
              <WaterOrb color={c} size={22} interactive />
            </button>
          ))}
        </div>
      </Row>
      <Row title={t('settings.clipboard.smartAi')} desc={t('settings.clipboard.smartAiDesc')}>
        <Switch checked={cb.smartAi} onChange={(v) => set((d) => void (d.clipboard.smartAi = v))} />
      </Row>
      {cb.smartAi && (
        <Row title={t('settings.clipboard.smartModel')} desc={t('settings.clipboard.smartModelDesc')}>
          <Select
            value={smartModels.some((m) => m.value === cb.smartModel) ? cb.smartModel : ''}
            width={220}
            options={[{ value: '', label: t('settings.clipboard.smartModelDefault') }, ...smartModels]}
            onChange={(v) => set((d) => void (d.clipboard.smartModel = v))}
          />
        </Row>
      )}
      {isMac && (
        <Row title={t('settings.clipboard.smsCodes')} desc={t('settings.clipboard.smsCodesDesc')}>
          <Switch checked={cb.smsCodes} onChange={(v) => set((d) => void (d.clipboard.smsCodes = v))} />
        </Row>
      )}
      {isMac && cb.smsCodes && perms.data?.fullDiskAccess === false && (
        <Row title={t('settings.permissions.fullDisk')} desc={t('settings.permissions.fullDiskDesc')}>
          <Button size="sm" onClick={() => void system.requestPermission('fullDiskAccess').catch(notify.error)}>
            {t('settings.permissions.grant')}
          </Button>
        </Row>
      )}
      <MailCodesRows settings={settings} set={set} />
      <Row title={t('settings.clipboard.otpMask')} desc={t('settings.clipboard.otpMaskDesc')}>
        <Switch checked={cb.otpMask} onChange={(v) => set((d) => void (d.clipboard.otpMask = v))} />
      </Row>
      <Row title={t('settings.clipboard.otpExpire')} desc={t('settings.clipboard.otpExpireDesc')}>
        <>
          {otpExpireMode === 'custom' && (
            <>
              <TextField
                key={cb.otpExpireSecs}
                type="number"
                min={5}
                max={86400}
                defaultValue={cb.otpExpireSecs || 120}
                style={{ width: 84 }}
                onBlur={(e) => {
                  const secs = Math.round(Number(e.target.value));
                  if (secs >= 5 && secs <= 86400) set((d) => void (d.clipboard.otpExpireSecs = secs));
                }}
              />
              <span className="set-row__value">{t('settings.clipboard.otpSeconds')}</span>
            </>
          )}
          <Select
            value={otpExpireMode}
            width={120}
            options={[...OTP_EXPIRE_PRESETS, 'custom'].map((v) => ({ value: v, label: t(`settings.clipboard.otpExpireOpt.${v}`) }))}
            onChange={(v) => {
              setOtpCustom(v === 'custom');
              if (v !== 'custom') set((d) => void (d.clipboard.otpExpireSecs = Number(v)));
            }}
          />
        </>
      </Row>
      <Row title={t('settings.clipboard.respectPrivacy')} desc={t('settings.clipboard.respectPrivacyDesc')}>
        <Switch checked={cb.respectPrivacyFlag} onChange={(v) => set((d) => void (d.clipboard.respectPrivacyFlag = v))} />
      </Row>
      <Row title={t('settings.clipboard.blacklist')} desc={t('settings.clipboard.blacklistDesc')}>
        <Switch checked={cb.useBlacklist} onChange={(v) => set((d) => void (d.clipboard.useBlacklist = v))} />
      </Row>
      {cb.useBlacklist && (
        <Row title={t('settings.clipboard.blacklistApps')}>
          <TextField
            defaultValue={cb.blacklist.join(', ')}
            placeholder="keepass.exe, 1password.exe"
            style={{ width: 280 }}
            onBlur={(e) =>
              set((d) => {
                d.clipboard.blacklist = e.target.value
                  .split(/[,，\s]+/)
                  .map((s) => s.trim())
                  .filter(Boolean);
              })
            }
          />
        </Row>
      )}
      <Row title={t('settings.clipboard.retention')} desc={t('settings.clipboard.retentionDesc')}>
        <Select
          value={String(cb.retentionDays)}
          options={['0', '30', '90', '180', '365'].map((v) => ({ value: v, label: v === '0' ? t('settings.clipboard.forever') : t('settings.clipboard.days', { count: Number(v) }) }))}
          onChange={(v) => set((d) => void (d.clipboard.retentionDays = Number(v)))}
        />
      </Row>
      <Row title={t('settings.clipboard.maxItems')}>
        <Select
          value={String(cb.retentionMaxItems)}
          options={['0', '10000', '50000'].map((v) => ({ value: v, label: v === '0' ? t('settings.clipboard.unlimited') : Number(v).toLocaleString() }))}
          onChange={(v) => set((d) => void (d.clipboard.retentionMaxItems = Number(v)))}
        />
      </Row>
      <Row title={t('settings.clipboard.limits')}>
        <Select
          value={String(cb.maxTextMb)}
          width={96}
          options={['1', '5', '20'].map((v) => ({ value: v, label: t('settings.clipboard.textMb', { mb: v }) }))}
          onChange={(v) => set((d) => void (d.clipboard.maxTextMb = Number(v)))}
        />
        <Select
          value={String(cb.maxImageMb)}
          width={96}
          options={['10', '30', '100'].map((v) => ({ value: v, label: t('settings.clipboard.imageMb', { mb: v }) }))}
          onChange={(v) => set((d) => void (d.clipboard.maxImageMb = Number(v)))}
        />
      </Row>
      <Row title={t('settings.clipboard.clear')} desc={t('settings.clipboard.clearDesc')}>
        <Button
          size="sm"
          variant="danger"
          onClick={() =>
            void confirmDialog({ title: t('clip.clearTitle'), body: t('clip.clearBody'), confirmLabel: t('clip.clear'), danger: true }).then((ok) => {
              if (!ok) return;
              clipboard
                .clear('unpinned')
                .then((n) => notify.success(t('clip.cleared', { count: n })))
                .catch(notify.error);
            })
          }
        >
          {t('clip.clear')}
        </Button>
      </Row>
    </Group>
    </>
  );
}
