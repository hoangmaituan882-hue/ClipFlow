// 设置页：截图、录屏 / GIF 与长截图分组（按需懒加载）。

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FolderOpen } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { record } from '@/lib/ipc/capture';
import { system } from '@/lib/ipc/system';
import { accelLabel, isMac } from '@/lib/platform';
import { useSettingsStore } from '@/lib/settings';
import type { AppInfo, MediaKind, Settings } from '@/lib/types';
import { Button, Segmented, Select, Slider, Switch, TextField } from '@/ui/controls';
import { notify } from '@/ui/host';

import { FrameStyleRows } from '../FrameStyleRows';
import { Group, Row } from '../settingsParts';
import { ToolbarOrder } from '../ToolbarOrder';

export default function CaptureRecordSection({
  settings,
  set,
  infoData,
  mediaEnabled,
}: {
  settings: Settings;
  set: (mutate: (d: Settings) => void) => void;
  infoData?: AppInfo;
  mediaEnabled: boolean;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const info = { data: infoData };
  const c = settings.capture;
  const rec = settings.record;
  const customSaveDir = c.saveDirectory?.trim() || null;
  const displaySaveDir = customSaveDir || info.data?.defaultSaveDir || info.data?.saveDir || '';

  const updateSaveDir = (dir: string | null) => {
    useSettingsStore
      .getState()
      .update((d) => void (d.capture.saveDirectory = dir))
      .then(() => {
        void qc.invalidateQueries({ queryKey: ['app-info'] });
        void qc.invalidateQueries({ queryKey: ['storage-breakdown'] });
      })
      .catch(notify.error);
  };

  const mediaAccess = useQuery({
    queryKey: ['media-access'],
    queryFn: async () => ({
      microphone: await record.mediaAccess('microphone'),
      camera: await record.mediaAccess('camera'),
    }),
    enabled: mediaEnabled,
    refetchOnWindowFocus: true,
  });

  // 打开麦克风 / 摄像头：先问系统要权限（第一次会弹框），被拒了就不打开，提示去系统设置里开
  const toggleMedia = async (kind: MediaKind, on: boolean) => {
    if (on) {
      const access = await record.mediaRequest(kind).catch(() => 'denied' as const);
      void qc.invalidateQueries({ queryKey: ['media-access'] });
      if (access !== 'granted') {
        notify.error(t('settings.record.denied', { name: t(`settings.record.${kind}`) }));
        return;
      }
    }
    set((d) => void (d.record[kind] = on));
  };

  const mediaDesc = (kind: MediaKind) => {
    const access = mediaAccess.data?.[kind];
    return access === 'denied' ? t('settings.record.deniedDesc') : t(`settings.record.${kind}Desc`);
  };

  return (
    <>
    <Group id="capture" title={t('settings.section.capture')}>
      <Row title={t('settings.capture.finishAction')}>
        <Select
          value={c.finishAction}
          options={[
            { value: 'copy', label: t('settings.capture.finishCopy') },
            { value: 'copyAndSave', label: t('settings.capture.finishCopySave') },
          ]}
          onChange={(v) => set((d) => void (d.capture.finishAction = v))}
        />
      </Row>
      <Row title={t('settings.capture.saveToLibrary')} desc={t('settings.capture.saveToLibraryDesc')}>
        <Switch checked={c.saveToLibrary} onChange={(v) => set((d) => void (d.capture.saveToLibrary = v))} />
      </Row>
      <Row title={t('settings.capture.saveDir')} desc={<span className="cn-selectable">{displaySaveDir}</span>}>
        <Button
          size="sm"
          onClick={() =>
            void system
              .pickDirectory()
              .then((dir) => {
                if (dir) updateSaveDir(dir);
              })
              .catch(notify.error)
          }
        >
          {t('common.change')}
        </Button>
        {customSaveDir && (
          <Button size="sm" variant="ghost" onClick={() => updateSaveDir(null)}>
            {t('settings.capture.saveDirReset')}
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={FolderOpen} onClick={() => void system.openFolder('save').catch(notify.error)}>
          {t('common.open')}
        </Button>
      </Row>
      <Row title={t('settings.capture.fileName')} desc={t('settings.capture.fileNameDesc')}>
        <TextField
          defaultValue={c.fileNameTemplate}
          style={{ width: 240 }}
          onBlur={(e) => e.target.value.trim() && set((d) => void (d.capture.fileNameTemplate = e.target.value.trim()))}
        />
      </Row>
      <Row title={t('settings.capture.format')}>
        <Segmented
          value={c.imageFormat}
          options={[
            { value: 'png', label: 'PNG' },
            { value: 'jpg', label: 'JPG' },
          ]}
          onChange={(v) => set((d) => void (d.capture.imageFormat = v))}
        />
      </Row>
      {c.imageFormat === 'jpg' && (
        <Row title={t('settings.capture.jpgQuality')}>
          <span className="set-row__value cn-numeric">{c.jpgQuality}</span>
          <Slider value={c.jpgQuality} min={60} max={100} onChange={(v) => set((d) => void (d.capture.jpgQuality = v))} />
        </Row>
      )}
      <Row title={t('settings.capture.maskOpacity')} desc={t('settings.capture.maskOpacityDesc')}>
        <span className="set-row__value cn-numeric">{c.maskOpacity > 0 ? `${Math.round(c.maskOpacity * 100)}%` : t('settings.capture.noDim')}</span>
        <Slider value={Math.round(c.maskOpacity * 100)} min={0} max={80} onChange={(v) => set((d) => void (d.capture.maskOpacity = v / 100))} />
      </Row>
      <Row title={t('settings.capture.instantAction')} desc={t('settings.capture.instantActionDesc', { hotkey: accelLabel(settings.hotkeys.instant) })}>
        <Select
          value={c.instantAction}
          options={[
            { value: 'select', label: t('settings.capture.instantSelect') },
            { value: 'copy', label: t('settings.capture.instantCopy') },
            { value: 'save', label: t('settings.capture.instantSave') },
          ]}
          onChange={(v) => set((d) => void (d.capture.instantAction = v))}
        />
      </Row>
      <Row title={t('settings.capture.instantCursor')} desc={t('settings.capture.instantCursorDesc')}>
        <Switch checked={c.instantCursor} onChange={(v) => set((d) => void (d.capture.instantCursor = v))} />
      </Row>
      <div className="set-row set-row--stack">
        <div className="set-row__label">
          <div className="set-row__title">{t('settings.capture.toolbarOrder')}</div>
          <div className="set-row__desc">{t('settings.capture.toolbarOrderDesc')}</div>
        </div>
        <ToolbarOrder value={c} onChange={(v) => set((d) => void Object.assign(d.capture, v))} />
      </div>
      <Row title={t('settings.capture.toolbarStyle')} desc={t('settings.capture.toolbarStyleDesc')}>
        <Segmented
          value={c.toolbarStyle === 'frosted' || c.toolbarStyle === 'glass' ? c.toolbarStyle : 'flat'}
          options={[
            { value: 'glass', label: t('settings.capture.toolbarStyleOpt.glass') },
            { value: 'frosted', label: t('settings.capture.toolbarStyleOpt.frosted') },
            { value: 'flat', label: t('settings.capture.toolbarStyleOpt.flat') },
          ]}
          onChange={(v) => set((d) => void (d.capture.toolbarStyle = v))}
        />
      </Row>
      <FrameStyleRows
        name={t('settings.frame.captureName')}
        value={c.frame}
        onChange={(v) => set((d) => void (d.capture.frame = v))}
        record={{ value: c.recordHandles ?? 'halfBar', onChange: (v) => set((d) => void (d.capture.recordHandles = v)) }}
      />
      <Row title={t('settings.capture.magnifier')}>
        <Switch checked={c.showMagnifier} onChange={(v) => set((d) => void (d.capture.showMagnifier = v))} />
      </Row>
      <Row title={t('settings.capture.colorFormat')} desc={t('settings.capture.colorFormatDesc')}>
        <Segmented
          value={c.colorFormat}
          options={[
            { value: 'hex', label: 'HEX' },
            { value: 'rgb', label: 'RGB' },
            { value: 'hsl', label: 'HSL' },
          ]}
          onChange={(v) => set((d) => void (d.capture.colorFormat = v))}
        />
      </Row>
      <Row title={t('settings.capture.detectLevel')} desc={t('settings.capture.detectLevelDesc')}>
        <Segmented
          // 以前还有一档"区块"（只框大块）：和"元素"用的是同一批框、只是丢掉小的，剩下的常是看不见的包装层，
          // 反而框错；元素档本来就能滚轮切外层 / 内层，所以去掉了
          value={!c.detectWindows ? 'off' : !c.detectChildWindows ? 'window' : 'element'}
          options={(['off', 'window', 'element'] as const).map((v) => ({ value: v, label: t(`settings.capture.detectLevelOpt.${v}`) }))}
          onChange={(v) =>
            set((d) => {
              d.capture.detectWindows = v !== 'off';
              d.capture.detectChildWindows = v === 'element';
              d.capture.elementLevel = 'element';
            })
          }
        />
      </Row>
      <Row title={t('settings.capture.autoScanCodes')} desc={t('settings.capture.autoScanCodesDesc')}>
        <Switch checked={c.autoScanCodes} onChange={(v) => set((d) => void (d.capture.autoScanCodes = v))} />
      </Row>
      <Row title={t('settings.capture.inplaceOriginal')} desc={t('settings.capture.inplaceOriginalDesc')}>
        <Segmented
          value={c.inplaceOriginal}
          options={(['side', 'toggle'] as const).map((v) => ({ value: v, label: t(`settings.capture.inplaceOriginalOpt.${v}`) }))}
          onChange={(v) => set((d) => void (d.capture.inplaceOriginal = v))}
        />
      </Row>
      <Row title={t('settings.capture.snap')} desc={t('settings.capture.snapDesc')}>
        <span className="set-row__value cn-numeric">{c.snapThreshold}px</span>
        <Slider value={c.snapThreshold} min={0} max={24} onChange={(v) => set((d) => void (d.capture.snapThreshold = v))} />
      </Row>
      <Row title={t('settings.capture.rightClick')}>
        <Select
          value={c.rightClick}
          options={[
            { value: 'none', label: t('settings.capture.rightClickNone') },
            { value: 'exit', label: t('settings.capture.rightClickExit') },
            { value: 'cancelSelection', label: t('settings.capture.rightClickCancel') },
          ]}
          onChange={(v) => set((d) => void (d.capture.rightClick = v))}
        />
      </Row>
      <Row title={t('settings.capture.overlayMemoryMode')}>
        <Select
          value={
            isMac && (!c.overlayMemoryMode || c.overlayMemoryMode === 'idle_release')
              ? 'keep_alive'
              : (c.overlayMemoryMode ?? 'idle_release')
          }
          options={
            isMac
              ? [
                  { value: 'keep_alive', label: t('settings.capture.overlayMemoryModeOpt.keepAlive') },
                  { value: 'release_on_close', label: t('settings.capture.overlayMemoryModeOpt.releaseOnClose') },
                ]
              : [
                  { value: 'idle_release', label: t('settings.capture.overlayMemoryModeOpt.idleRelease') },
                  { value: 'release_on_close', label: t('settings.capture.overlayMemoryModeOpt.releaseOnClose') },
                  { value: 'keep_alive', label: t('settings.capture.overlayMemoryModeOpt.keepAlive') },
                ]
          }
          onChange={(v) => set((d) => void (d.capture.overlayMemoryMode = v))}
        />
      </Row>
    </Group>

    <Group id="record" title={t('settings.section.record')}>
      <Row title={t('settings.record.gifResolution')} desc={t('settings.record.gifResolutionDesc')}>
        <Segmented
          value={rec.gifResolution}
          options={[
            { value: 'original', label: t('settings.record.original') },
            { value: '1080p', label: '1080p' },
            { value: '720p', label: '720p' },
            { value: '480p', label: '480p' },
          ]}
          onChange={(v) => set((d) => void (d.record.gifResolution = v))}
        />
      </Row>
      <Row title={t('settings.capture.gifFps')} desc={t('settings.capture.gifFpsDesc')}>
        <Segmented
          value={String(c.gifFps)}
          options={['5', '10', '15', '20', '30'].map((v) => ({ value: v, label: `${v} fps` }))}
          onChange={(v) => set((d) => void (d.capture.gifFps = Number(v)))}
        />
      </Row>
      <Row title={t('settings.record.gifLoop')} desc={t('settings.record.gifLoopDesc')}>
        <Switch checked={rec.gifLoop} onChange={(v) => set((d) => void (d.record.gifLoop = v))} />
      </Row>
      <Row title={t('settings.record.cursor')}>
        <Switch checked={c.gifCursor} onChange={(v) => set((d) => void (d.capture.gifCursor = v))} />
      </Row>
      <Row title={t('settings.record.editBeforeSave')} desc={t('settings.record.editBeforeSaveDesc')}>
        <Switch checked={rec.editBeforeSave} onChange={(v) => set((d) => void (d.record.editBeforeSave = v))} />
      </Row>
    </Group>
    <Group id="record-video" title={t('settings.record.videoTitle')} note={t('settings.record.videoNote')}>
      <Row title={t('settings.record.resolution')} desc={t('settings.record.resolutionDesc')}>
        <Segmented
          value={rec.resolution}
          options={[
            { value: 'original', label: t('settings.record.original') },
            { value: '1080p', label: '1080p' },
            { value: '720p', label: '720p' },
          ]}
          onChange={(v) => set((d) => void (d.record.resolution = v))}
        />
      </Row>
      <Row title={t('settings.record.fps')}>
        <Segmented
          value={String(rec.fps)}
          options={['15', '24', '30', '60'].map((v) => ({ value: v, label: `${v} fps` }))}
          onChange={(v) => set((d) => void (d.record.fps = Number(v) as Settings['record']['fps']))}
        />
      </Row>
      <Row title={t('settings.record.quality')} desc={t('settings.record.qualityDesc')}>
        <span className="set-row__value cn-numeric">{rec.quality}</span>
        <Slider value={rec.quality} min={10} max={100} step={5} onChange={(v) => set((d) => void (d.record.quality = v))} />
      </Row>
      <Row title={t('settings.record.codec')} desc={t('settings.record.codecDesc')}>
        <Segmented
          value={rec.codec}
          options={[
            { value: 'h264', label: 'H.264' },
            { value: 'hevc', label: 'H.265' },
          ]}
          onChange={(v) => set((d) => void (d.record.codec = v))}
        />
      </Row>
      <Row title={t('settings.record.maxSeconds')}>
        <Select
          value={String(rec.maxSeconds)}
          options={[60, 180, 300, 600, 1800, 3600].map((v) => ({ value: String(v), label: t('settings.record.minutes', { count: v / 60 }) }))}
          onChange={(v) => set((d) => void (d.record.maxSeconds = Number(v)))}
        />
      </Row>
      <Row title={t('settings.record.systemAudio')} desc={t('settings.record.systemAudioDesc')}>
        <Switch checked={rec.systemAudio} onChange={(v) => set((d) => void (d.record.systemAudio = v))} />
      </Row>
      <Row title={t('settings.record.microphone')} desc={mediaDesc('microphone')}>
        <Switch checked={rec.microphone} onChange={(v) => void toggleMedia('microphone', v)} />
      </Row>
      {rec.systemAudio && rec.microphone && (
        <Row title={t('settings.record.separateTracks')} desc={t('settings.record.separateTracksDesc')}>
          <Switch checked={rec.separateAudioTracks} onChange={(v) => set((d) => void (d.record.separateAudioTracks = v))} />
        </Row>
      )}
      <Row title={t('settings.record.camera')} desc={mediaDesc('camera')}>
        <Switch checked={rec.camera} onChange={(v) => void toggleMedia('camera', v)} />
      </Row>
      {rec.camera && (
        <>
          <Row title={t('record.fx.cameraShape')} desc={t('settings.record.cameraPlace')}>
            <Segmented
              value={rec.cameraShape}
              options={(['circle', 'square', 'rounded'] as const).map((v) => ({ value: v, label: t(`record.fx.shape.${v}`) }))}
              onChange={(v) => set((d) => void (d.record.cameraShape = v))}
            />
          </Row>
          <Row title={t('settings.record.cameraSize')}>
            <span className="set-row__value cn-numeric">{rec.cameraPx}px</span>
            <Slider value={rec.cameraPx} min={60} max={480} step={10} onChange={(v) => set((d) => void (d.record.cameraPx = v))} />
          </Row>
        </>
      )}
    </Group>

    <Group id="longshot" title={t('settings.section.longshot')} note={t('settings.longshot.note')}>
      <Row title={t('settings.longshot.debounce')} desc={t('settings.longshot.debounceDesc')}>
        <span className="set-row__value cn-numeric">{settings.longshot.scrollDebounceMs}ms</span>
        <Slider
          value={settings.longshot.scrollDebounceMs}
          min={100}
          max={400}
          step={20}
          onChange={(v) => set((d) => void (d.longshot.scrollDebounceMs = v))}
        />
      </Row>
      <Row title={t('settings.longshot.maxHeight')}>
        <Select
          value={String(settings.longshot.maxHeight)}
          options={['8000', '16000', '32000'].map((v) => ({ value: v, label: `${Number(v).toLocaleString()} px` }))}
          onChange={(v) => set((d) => void (d.longshot.maxHeight = Number(v)))}
        />
      </Row>
    </Group>
    </>
  );
}
