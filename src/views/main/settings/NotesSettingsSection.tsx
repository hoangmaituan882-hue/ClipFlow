// 设置页：边缘便签外观、色板、停靠、提醒音效、字体与快捷键分组（按需懒加载）。

import { Check, Cloud, ExternalLink, FolderOpen, Plus, RefreshCw, Sparkles, Volume2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { system } from '@/lib/ipc/system';
import { notes } from '@/lib/ipc/workspace';
import { isMac } from '@/lib/platform';
import type { HotkeyAction, HotkeyStatus, NoteColor, NoteDockEdge, NoteDockStyle, NoteManagerLayout, NotePresetColor, Settings } from '@/lib/types';
import { Button, Segmented, Switch, TextField } from '@/ui/controls';
import { HotkeyInput } from '@/ui/HotkeyInput';
import { notify } from '@/ui/host';
import { NoteFontSettings } from '@/views/notes/NoteFontSettings';
import { playNoteReminderChime } from '@/views/notes/noteSound';
import { buildPaletteList, isHexColor, paletteOf } from '@/views/notes/noteTheme';

import { Group, Row } from '../settingsParts';

export default function NotesSettingsSection({
  settings,
  set,
  hotkeysData,
  setHotkey,
  onReplayNotesOnboarding,
}: {
  settings: Settings;
  set: (mutate: (d: Settings) => void) => void;
  hotkeysData?: HotkeyStatus[];
  setHotkey: (action: HotkeyAction, accel: string) => void;
  onReplayNotesOnboarding?: () => void;
}) {
  const { t } = useTranslation();
  const hk = (action: HotkeyAction) => hotkeysData?.find((h) => h.action === action);

  return (
    <>
    <Group id="notes" title={t('settings.section.notes')} note={t('settings.notes.note')}>
      <Row title={t('settings.notes.enabled')} desc={t('settings.notes.enabledDesc')}>
        <Switch
          checked={settings.notes.enabled}
          onChange={(v) => set((d) => void (d.notes.enabled = v))}
          label={t('settings.notes.enabled')}
        />
      </Row>
      <Row title={t('settings.notes.managerLayout')} desc={t('settings.notes.managerLayoutDesc')}>
        <Segmented
          value={(settings.notes.managerLayout ?? 'shelf') as NoteManagerLayout}
          options={[
            { value: 'shelf' as NoteManagerLayout, label: t('settings.notes.layoutShelf') },
            { value: 'classic' as NoteManagerLayout, label: t('settings.notes.layoutClassic') },
          ]}
          onChange={(v) => set((d) => void (d.notes.managerLayout = v))}
        />
      </Row>
      <Row title={t('settings.notes.onboarding')} desc={t('settings.notes.onboardingDesc')}>
        <Button
          variant="secondary"
          onClick={() => onReplayNotesOnboarding?.()}
        >
          <Sparkles size={13} strokeWidth={1.85} />
          {t('settings.notes.replayOnboarding')}
        </Button>
      </Row>
      <Row title={t('settings.notes.dockStyle')} desc={t('settings.notes.dockStyleDesc')}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {(['dots', 'stack'] as NoteDockStyle[]).map((styleId) => {
            const active = (settings.notes.dockStyle ?? 'dots') === styleId;
            const edge = settings.notes.dockEdge ?? 'right';
            const isLeft = edge === 'left';
            const isBottom = edge === 'bottom';
            return (
              <button
                key={styleId}
                type="button"
                aria-pressed={active}
                onClick={() => set((d) => void (d.notes.dockStyle = styleId))}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  gap: 5,
                  padding: 0,
                  background: 'transparent',
                  cursor: 'pointer',
                }}
              >
                <span
                  style={{
                    position: 'relative',
                    width: 96,
                    height: 60,
                    borderRadius: 10,
                    border: active ? '2px solid var(--cn-accent)' : '1px solid var(--cn-separator)',
                    background: 'var(--cn-fill-quaternary)',
                    boxShadow: active ? '0 0 0 2px color-mix(in srgb, var(--cn-accent) 20%, transparent)' : 'none',
                    overflow: 'hidden',
                    display: 'block',
                    transition: 'border-color 150ms ease, box-shadow 150ms ease',
                  }}
                >
                  {active && (
                    <span
                      style={{
                        position: 'absolute',
                        left: 5,
                        top: 5,
                        width: 14,
                        height: 14,
                        borderRadius: '50%',
                        background: 'var(--cn-accent)',
                        color: '#fff',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <Check size={9} strokeWidth={3} />
                    </span>
                  )}
                  {styleId === 'dots' ? (
                    <span
                      style={{
                        position: 'absolute',
                        ...(isBottom
                          ? { bottom: 0, left: '50%', transform: 'translateX(-50%)', flexDirection: 'row', padding: '2px 4px', borderRadius: '4px 4px 0 0' }
                          : isLeft
                            ? { left: 0, top: '50%', transform: 'translateY(-50%)', flexDirection: 'column', padding: '4px 2px', borderRadius: '0 4px 4px 0' }
                            : { right: 0, top: '50%', transform: 'translateY(-50%)', flexDirection: 'column', padding: '4px 2px', borderRadius: '4px 0 0 4px' }),
                        background: 'rgba(34, 36, 48, 0.56)',
                        display: 'inline-flex',
                        gap: 2,
                      }}
                    >
                      {['#f5e27a', '#a8e6cf', '#a8d1ff', '#f8b195'].map((c) => (
                        <span
                          key={c}
                          style={{
                            width: isBottom ? 6 : 2.5,
                            height: isBottom ? 2.5 : 6,
                            borderRadius: 2,
                            background: c,
                          }}
                        />
                      ))}
                    </span>
                  ) : (
                    <span
                      style={{
                        position: 'absolute',
                        ...(isBottom
                          ? { bottom: 0, left: '50%', transform: 'translateX(-50%)', width: 26, height: 11 }
                          : isLeft
                            ? { left: 0, top: '50%', transform: 'translateY(-50%)', width: 11, height: 26 }
                            : { right: 0, top: '50%', transform: 'translateY(-50%)', width: 11, height: 26 }),
                      }}
                    >
                      {['#f5e27a', '#a8d1ff', '#f8b195'].map((c, idx) => (
                        <span
                          key={c}
                          style={{
                            position: 'absolute',
                            ...(isBottom
                              ? { bottom: 0, left: idx * 3, width: 18, height: 10 - idx * 1.2, borderRadius: '3px 3px 0 0' }
                              : isLeft
                                ? { left: 0, top: idx * 3, width: 10 - idx * 1.2, height: 18, borderRadius: '0 3px 3px 0' }
                                : { right: 0, top: idx * 3, width: 10 - idx * 1.2, height: 18, borderRadius: '3px 0 0 3px' }),
                            background: c,
                            border: '0.5px solid rgba(0,0,0,0.14)',
                            zIndex: 5 - idx,
                          }}
                        />
                      ))}
                    </span>
                  )}
                </span>
                <span
                  style={{
                    fontSize: 11.5,
                    fontWeight: active ? 600 : 400,
                    color: active ? 'var(--cn-accent)' : 'var(--cn-label-secondary)',
                  }}
                >
                  {t(styleId === 'dots' ? 'settings.notes.dockStyleDots' : 'settings.notes.dockStyleStack')}
                </span>
              </button>
            );
          })}
        </div>
      </Row>
      <Row title={t('settings.notes.dockEdge')} desc={t('settings.notes.dockEdgeDesc')}>
        <Segmented
          value={settings.notes.dockEdge ?? 'right'}
          options={[
            { value: 'left' as NoteDockEdge, label: t('settings.notes.edgeLeft') },
            { value: 'bottom' as NoteDockEdge, label: t('settings.notes.edgeBottom') },
            { value: 'right' as NoteDockEdge, label: t('settings.notes.edgeRight') },
          ]}
          onChange={(v) => set((d) => void (d.notes.dockEdge = v))}
        />
      </Row>
      <NoteFontSettings settings={settings} set={set} />
      <Row title={t('settings.notes.defaultColor')} desc={t('settings.notes.defaultColorDesc')}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
          {buildPaletteList(settings.notes.customPalette).map((cid: NoteColor) => {
            const selected = settings.notes.defaultColor === cid;
            const p = paletteOf(cid);
            const label = isHexColor(cid) ? cid : t(`notes.colors.${cid as NotePresetColor}`);
            return (
              <button
                key={cid}
                type="button"
                title={label}
                aria-label={label}
                onClick={() => set((d) => void (d.notes.defaultColor = cid))}
                style={{
                  width: 20,
                  height: 20,
                  borderRadius: '50%',
                  backgroundColor: p.bg,
                  border: selected ? '1.5px solid var(--cn-bg)' : '1px solid rgba(0,0,0,0.16)',
                  boxShadow: selected ? '0 0 0 1.6px var(--cn-label)' : 'none',
                  transform: selected ? 'scale(1.08)' : 'scale(1)',
                  transition: 'transform 150ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 150ms ease',
                }}
              />
            );
          })}
        </div>
      </Row>
      <Row title={t('settings.notes.customPalette')} desc={t('settings.notes.customPaletteDesc')}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {(settings.notes.customPalette ?? []).map((hex) => (
            <span
              key={hex}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '2px 6px 2px 4px',
                borderRadius: 999,
                background: 'var(--cn-fill-tertiary)',
                fontSize: 11,
              }}
            >
              <span
                style={{
                  width: 12,
                  height: 12,
                  borderRadius: '50%',
                  backgroundColor: hex,
                  border: '1px solid rgba(0,0,0,0.18)',
                }}
              />
              <span className="cn-mono">{hex}</span>
              <button
                type="button"
                aria-label={t('common.delete')}
                onClick={() =>
                  set((d) => {
                    d.notes.customPalette = (d.notes.customPalette ?? []).filter((c) => c !== hex);
                    if (d.notes.defaultColor === hex) d.notes.defaultColor = 'green';
                  })
                }
                style={{ display: 'inline-flex', opacity: 0.65, cursor: 'pointer' }}
              >
                <X size={11} />
              </button>
            </span>
          ))}
          {(settings.notes.customPalette?.length ?? 0) < 6 && (
            <label
              title={t('notes.pickCustomColor')}
              style={{
                position: 'relative',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '3px 8px',
                borderRadius: 7,
                border: '1px dashed var(--cn-separator)',
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              <Plus size={12} />
              <span>{t('settings.notes.addColor')}</span>
              <input
                type="color"
                defaultValue="#F8D7E8"
                onChange={(e) => {
                  const hex = e.target.value.toUpperCase();
                  set((d) => {
                    const list = d.notes.customPalette ?? [];
                    if (!list.includes(hex) && list.length < 6) {
                      d.notes.customPalette = [...list, hex];
                    }
                  });
                }}
                style={{ position: 'absolute', inset: 0, opacity: 0, cursor: 'pointer', width: '100%' }}
              />
            </label>
          )}
        </div>
      </Row>
      <Row title={t('settings.notes.markdownPreview')} desc={t('settings.notes.markdownPreviewDesc')}>
        <Switch
          checked={settings.notes.markdownPreview ?? false}
          onChange={(v) => set((d) => void (d.notes.markdownPreview = v))}
          label={t('settings.notes.markdownPreview')}
        />
      </Row>
      <Row title={t('settings.notes.reminderSound')} desc={t('settings.notes.reminderSoundDesc')}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Button
            size="sm"
            variant="ghost"
            icon={Volume2}
            onClick={() => playNoteReminderChime()}
          >
            {t('settings.notes.reminderSoundPreview')}
          </Button>
          <Switch
            checked={settings.notes.reminderSound ?? true}
            onChange={(v) => set((d) => void (d.notes.reminderSound = v))}
            label={t('settings.notes.reminderSound')}
          />
        </div>
      </Row>
      <Row
        title={t('settings.notes.voiceAutoTranscribe')}
        desc={t('settings.notes.voiceAutoTranscribeDesc')}
      >
        <Switch
          checked={settings.notes.voiceAutoTranscribe ?? true}
          onChange={(v) => set((d) => void (d.notes.voiceAutoTranscribe = v))}
          label={t('settings.notes.voiceAutoTranscribe')}
        />
      </Row>
      <Row
        title={t('settings.notes.voiceAsrEndpoint')}
        desc={t('settings.notes.voiceAsrEndpointDesc')}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          <TextField
            value={settings.notes.voiceAsrBaseUrl ?? ''}
            onChange={(e) => {
              const v = e.target.value;
              set((d) => void (d.notes.voiceAsrBaseUrl = v));
            }}
            placeholder="https://api.siliconflow.cn/v1"
            style={{ width: 210 }}
          />
          <TextField
            value={settings.notes.voiceAsrModel ?? ''}
            onChange={(e) => {
              const v = e.target.value;
              set((d) => void (d.notes.voiceAsrModel = v));
            }}
            placeholder="FunAudioLLM/SenseVoiceSmall"
            style={{ width: 195 }}
          />
        </div>
      </Row>
      <Row title={t('settings.notes.cloudSync')} desc={t('settings.notes.cloudSyncDesc')}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Button
            size="sm"
            icon={Cloud}
            onClick={() =>
              void notes
                .syncNow()
                .then((count) => notify.success(t('notes.syncSuccess', { count })))
                .catch(notify.error)
            }
          >
            {t('notes.syncNow')}
          </Button>
          <Switch
            checked={settings.notes.cloudSync ?? true}
            onChange={(v) => set((d) => void (d.notes.cloudSync = v))}
            label={t('settings.notes.cloudSync')}
          />
        </div>
      </Row>
      <Row
        title={t('settings.notes.notesFolder')}
        desc={
          settings.notes.notesFolder?.trim() ? (
            <span className="cn-selectable">{settings.notes.notesFolder}</span>
          ) : (
            t('settings.notes.notesFolderDesc')
          )
        }
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <Button
            size="sm"
            icon={FolderOpen}
            onClick={() =>
              void system.pickDirectory().then((dir) => {
                if (dir) {
                  set((d) => void (d.notes.notesFolder = dir));
                }
              })
            }
          >
            {t('settings.notes.chooseFolder')}
          </Button>
          {settings.notes.notesFolder?.trim() && (
            <>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void notes.openFolder().catch(notify.error)}
              >
                {t('common.open')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon={RefreshCw}
                onClick={() =>
                  void notes
                    .syncFolderNow()
                    .then((count) => notify.success(t('notes.folderSyncSuccess', { count })))
                    .catch(notify.error)
                }
              >
                {t('settings.notes.syncFolderNow')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => set((d) => void (d.notes.notesFolder = ''))}
              >
                {t('settings.translate.clear')}
              </Button>
            </>
          )}
        </div>
      </Row>
      {(['notesManager', 'notesNew', 'notesOpenLast', 'notesToggleDeck'] as HotkeyAction[]).map((a) => {
        const status = hk(a);
        return (
          <Row
            key={a}
            title={t(`settings.hotkeys.${a}`)}
            desc={status && !status.ok ? <span className="set-row__error">{status.error}</span> : undefined}
          >
            <HotkeyInput value={settings.hotkeys[a]} error={status ? !status.ok : false} onChange={(v) => setHotkey(a, v)} />
          </Row>
        );
      })}
      <Row
        title={t('settings.notes.editorShortcuts')}
        desc={t('settings.notes.editorShortcutsDesc', { mod: isMac ? '⌘' : 'Ctrl+' })}
      />
      <Row title={t('settings.notes.hideInFullscreen')} desc={t('settings.notes.hideInFullscreenDesc')}>
        <Switch
          checked={settings.notes.hideInFullscreen}
          onChange={(v) => set((d) => void (d.notes.hideInFullscreen = v))}
          label={t('settings.notes.hideInFullscreen')}
        />
      </Row>
      <Row title={t('settings.notes.excludeFromCapture')} desc={t('settings.notes.excludeFromCaptureDesc')}>
        <Switch
          checked={settings.notes.excludeFromCapture}
          onChange={(v) => set((d) => void (d.notes.excludeFromCapture = v))}
          label={t('settings.notes.excludeFromCapture')}
        />
      </Row>
      <Row title={t('settings.notes.openManager')}>
        <Button size="sm" icon={ExternalLink} onClick={() => void notes.openManager()}>
          {t('notes.allNotes')}
        </Button>
      </Row>
    </Group>
    </>
  );
}
