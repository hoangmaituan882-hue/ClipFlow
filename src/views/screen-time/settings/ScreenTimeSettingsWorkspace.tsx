// 统一「设置」工作台（Apple macOS Grouped Inset Settings）：
// - 分段 1「记录与隐私」：收口抓帧与目标、隐私保护、灵动岛联动与系统多轨 9 项采集开关
// - 分段 2「AI 与模型」：复用 ScreenTimeAiSettings

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { HardDrive } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { useSettings, useSettingsStore } from '@/lib/settings';
import type { PulseCollectConfig, Settings } from '@/lib/types';
import { Button, Select, Switch } from '@/ui/controls';
import { notify } from '@/ui/overlays';

import { useScreenTime } from '../useScreenTimeState';
import { ScreenTimeAiSettings } from './ScreenTimeAiSettings';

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
    return <ScreenTimeAiSettings />;
  }

  const sr = settings?.screenRecord;
  if (!settings || !sr) return null;

  const pulse = pulseConfigQuery.data ?? DEFAULT_PULSE_CONFIG;

  const mutate = (fn: (draft: Settings) => void) => {
    void updateSettings(fn).catch(notify.error);
  };

  const updatePulse = async (patch: Partial<PulseCollectConfig>) => {
    const next: PulseCollectConfig = { ...pulse, ...patch };
    qc.setQueryData(['sr-pulse-config'], next);
    try {
      const saved = await screenRecord.pulseConfigSet(next);
      qc.setQueryData(['sr-pulse-config'], saved);
    } catch (err) {
      notify.error(err);
      void qc.invalidateQueries({ queryKey: ['sr-pulse-config'] });
    }
  };

  const activePulseCount = [
    pulse.activity,
    pulse.idle,
    pulse.cpuMem,
    pulse.gpuVram,
    pulse.netDisk,
    pulse.audioOut,
    pulse.audioIn,
    pulse.media,
    pulse.batteryPower,
  ].filter(Boolean).length;

  return (
    <div className="st-settings-page">
      {/* 区块 1：记录与目标 */}
      <section className="st-settings-section">
        <div className="st-settings-section__head">
          <h2 className="st-settings-section__title">{isZh ? '记录与目标' : 'Recording & Goals'}</h2>
        </div>

        <div className="st-settings-group">
          <div className="st-settings-row">
            <div className="st-settings-row__txt">
              <strong>{isZh ? '启用屏幕时间记录' : 'Track Screen Time'}</strong>
              <span>{isZh ? '在后台统计前台应用与心流分期，仅存本机' : 'Track foreground apps and focus stages locally'}</span>
            </div>
            <div className="st-settings-row__ctrl">
              <Switch
                checked={sr.enabled}
                label={isZh ? '启用屏幕时间记录' : 'Track Screen Time'}
                onChange={(v) =>
                  mutate((d) => {
                    d.screenRecord.enabled = v;
                  })
                }
              />
            </div>
          </div>

          <div className={`st-settings-row${!sr.enabled ? ' is-dim' : ''}`}>
            <div className="st-settings-row__txt">
              <strong>{isZh ? '视觉回溯抓帧' : 'Visual Recall Capture'}</strong>
              <span>{isZh ? '定时保存屏幕画面用于时间轴预览、OCR 检索与动态归纳' : 'Capture periodic screenshots for timeline scrub, OCR search, and AI summaries'}</span>
            </div>
            <div className="st-settings-row__ctrl">
              <Switch
                checked={sr.captureEnabled}
                disabled={!sr.enabled}
                label={isZh ? '视觉回溯抓帧' : 'Visual Recall Capture'}
                onChange={(v) =>
                  mutate((d) => {
                    d.screenRecord.captureEnabled = v;
                  })
                }
              />
            </div>
          </div>

          <div className={`st-settings-row${!sr.enabled || !sr.captureEnabled ? ' is-dim' : ''}`}>
            <div className="st-settings-row__txt">
              <strong>{isZh ? '截屏间隔' : 'Capture Interval'}</strong>
              <span>{isZh ? '相邻两帧之间的最小间隔；可在单个应用详情里单独覆盖' : 'Minimum delay between captured frames; overridable per app'}</span>
            </div>
            <div className="st-settings-row__ctrl">
              <Select
                size="sm"
                disabled={!sr.enabled || !sr.captureEnabled}
                ariaLabel={isZh ? '截屏间隔' : 'Capture Interval'}
                value={String(sr.captureIntervalSecs)}
                onChange={(v) =>
                  mutate((d) => {
                    d.screenRecord.captureIntervalSecs = Number(v);
                  })
                }
                options={[
                  { value: '5', label: isZh ? '每 5 秒' : 'Every 5s' },
                  { value: '10', label: isZh ? '每 10 秒' : 'Every 10s' },
                  { value: '15', label: isZh ? '每 15 秒' : 'Every 15s' },
                  { value: '30', label: isZh ? '每 30 秒' : 'Every 30s' },
                  { value: '60', label: isZh ? '每 60 秒' : 'Every 60s' },
                ]}
              />
            </div>
          </div>

          <div className={`st-settings-row${!sr.enabled || !sr.captureEnabled ? ' is-dim' : ''}`}>
            <div className="st-settings-row__txt">
              <strong>{isZh ? '单帧目标体积' : 'Target Frame Size'}</strong>
              <span>{isZh ? '自动调节画质以平衡清晰度与磁盘占用' : 'Auto-adjust JPEG quality to balance clarity and disk space'}</span>
            </div>
            <div className="st-settings-row__ctrl">
              <Select
                size="sm"
                disabled={!sr.enabled || !sr.captureEnabled}
                ariaLabel={isZh ? '单帧目标体积' : 'Target Frame Size'}
                value={String(sr.targetKb)}
                onChange={(v) =>
                  mutate((d) => {
                    d.screenRecord.targetKb = Number(v);
                  })
                }
                options={[
                  { value: '120', label: '120 KB' },
                  { value: '180', label: '180 KB' },
                  { value: '240', label: '240 KB' },
                  { value: '360', label: '360 KB' },
                  { value: '500', label: '500 KB' },
                ]}
              />
            </div>
          </div>

          <div className="st-settings-row">
            <div className="st-settings-row__txt">
              <strong>{isZh ? '每日专注目标' : 'Daily Focus Goal'}</strong>
              <span>{isZh ? '决定总览三环的合环进度基准' : 'Target used to close your daily focus ring'}</span>
            </div>
            <div className="st-settings-row__ctrl">
              <Select
                size="sm"
                ariaLabel={isZh ? '每日专注目标' : 'Daily Focus Goal'}
                value={String(sr.dailyFocusGoalMins)}
                onChange={(v) =>
                  mutate((d) => {
                    d.screenRecord.dailyFocusGoalMins = Number(v);
                  })
                }
                options={[
                  { value: '120', label: isZh ? '2 小时' : '2 hours' },
                  { value: '180', label: isZh ? '3 小时' : '3 hours' },
                  { value: '240', label: isZh ? '4 小时' : '4 hours' },
                  { value: '300', label: isZh ? '5 小时' : '5 hours' },
                  { value: '360', label: isZh ? '6 小时' : '6 hours' },
                  { value: '480', label: isZh ? '8 小时' : '8 hours' },
                ]}
              />
            </div>
          </div>

          <div className="st-settings-row">
            <div className="st-settings-row__txt">
              <strong>{isZh ? '无操作自动标记离开' : 'Idle Threshold'}</strong>
              <span>{isZh ? '超过该时长无键鼠操作时记为离开时段' : 'Mark away after no keyboard or mouse input'}</span>
            </div>
            <div className="st-settings-row__ctrl">
              <Select
                size="sm"
                ariaLabel={isZh ? '无操作自动标记离开' : 'Idle Threshold'}
                value={String(sr.idleAwaySecs)}
                onChange={(v) =>
                  mutate((d) => {
                    d.screenRecord.idleAwaySecs = Number(v);
                  })
                }
                options={[
                  { value: '120', label: isZh ? '2 分钟' : '2 min' },
                  { value: '180', label: isZh ? '3 分钟' : '3 min' },
                  { value: '300', label: isZh ? '5 分钟' : '5 min' },
                  { value: '600', label: isZh ? '10 分钟' : '10 min' },
                  { value: '900', label: isZh ? '15 分钟' : '15 min' },
                ]}
              />
            </div>
          </div>

          <div className="st-settings-row">
            <div className="st-settings-row__txt">
              <strong>{isZh ? '存储目录与自动维护' : 'Storage & Retention'}</strong>
              <span>{isZh ? '自定义保存位置、定时压缩与过期清理策略' : 'Custom directory, scheduled compression, and expiry'}</span>
            </div>
            <div className="st-settings-row__ctrl">
              <Button variant="secondary" size="sm" icon={HardDrive} onClick={() => st.setTab('storage')}>
                {isZh ? '管理存储' : 'Open Storage'}
              </Button>
            </div>
          </div>
        </div>
      </section>

      {/* 区块 2：隐私与安全 */}
      <section className="st-settings-section">
        <div className="st-settings-section__head">
          <h2 className="st-settings-section__title">{isZh ? '隐私与安全' : 'Privacy & Protection'}</h2>
        </div>

        <div className="st-settings-group">
          <div className="st-settings-row">
            <div className="st-settings-row__txt">
              <strong>{isZh ? '防窥模糊' : 'Privacy Blur'}</strong>
              <span>{isZh ? '即时模糊界面中的窗口标题与屏幕截图缩略图' : 'Blur window titles and screenshot thumbnails across Screen Time'}</span>
            </div>
            <div className="st-settings-row__ctrl">
              <Switch
                checked={st.privacyBlur}
                label={isZh ? '防窥模糊' : 'Privacy Blur'}
                onChange={st.togglePrivacyBlur}
              />
            </div>
          </div>

          <div className="st-settings-row">
            <div className="st-settings-row__txt">
              <strong>{isZh ? '跳过隐私与密码窗口' : 'Skip Private & Password Windows'}</strong>
              <span>{isZh ? '浏览器无痕窗口与密码管理器前台时不抓帧' : 'Never capture frames from incognito browsers or password managers'}</span>
            </div>
            <div className="st-settings-row__ctrl">
              <Switch
                checked={sr.skipPrivateWindows}
                label={isZh ? '跳过隐私与密码窗口' : 'Skip Private & Password Windows'}
                onChange={(v) =>
                  mutate((d) => {
                    d.screenRecord.skipPrivateWindows = v;
                  })
                }
              />
            </div>
          </div>

          <div className="st-settings-row">
            <div className="st-settings-row__txt">
              <strong>{isZh ? '敏感信息自动涂黑' : 'Auto-Redact Sensitive Regions'}</strong>
              <span>{isZh ? '抓帧时本地遮挡密码、密钥与银行卡等敏感文字区域' : 'Locally redact passwords, API keys, and card numbers before saving'}</span>
            </div>
            <div className="st-settings-row__ctrl">
              <Switch
                checked={sr.autoRedactSensitive}
                label={isZh ? '敏感信息自动涂黑' : 'Auto-Redact Sensitive Regions'}
                onChange={(v) =>
                  mutate((d) => {
                    d.screenRecord.autoRedactSensitive = v;
                  })
                }
              />
            </div>
          </div>

          <div className="st-settings-row">
            <div className="st-settings-row__txt">
              <strong>{isZh ? '始终保留收藏截图' : 'Always Keep Favorites'}</strong>
              <span>{isZh ? '星标收藏的画面不参与自动压缩或过期清理' : 'Exempt starred frames from automatic compression and cleanup'}</span>
            </div>
            <div className="st-settings-row__ctrl">
              <Switch
                checked={sr.keepStarred}
                label={isZh ? '始终保留收藏截图' : 'Always Keep Favorites'}
                onChange={(v) =>
                  mutate((d) => {
                    d.screenRecord.keepStarred = v;
                  })
                }
              />
            </div>
          </div>
        </div>
      </section>

      {/* 区块 3：灵动岛联动 */}
      <section className="st-settings-section">
        <div className="st-settings-section__head">
          <h2 className="st-settings-section__title">{isZh ? '灵动岛联动' : 'Dynamic Island'}</h2>
        </div>

        <div className="st-settings-group">
          <div className="st-settings-row">
            <div className="st-settings-row__txt">
              <strong>{isZh ? '同步心流与分心状态' : 'Sync Focus State to Island'}</strong>
              <span>{isZh ? '在灵动岛展示专注进度，并在持续分心时给出轻提醒' : 'Show focus progress on the Island and gently nudge when drifting'}</span>
            </div>
            <div className="st-settings-row__ctrl">
              <Switch
                checked={sr.islandSync}
                label={isZh ? '同步心流与分心状态' : 'Sync Focus State to Island'}
                onChange={(v) =>
                  mutate((d) => {
                    d.screenRecord.islandSync = v;
                  })
                }
              />
            </div>
          </div>

          <div className={`st-settings-row${!sr.islandSync ? ' is-dim' : ''}`}>
            <div className="st-settings-row__txt">
              <strong>{isZh ? '分心轻提醒阈值' : 'Drift Nudge Delay'}</strong>
              <span>{isZh ? '停留在分心应用超过该分钟数后弹出轻提示' : 'Wait this long in a distraction app before nudging'}</span>
            </div>
            <div className="st-settings-row__ctrl">
              <Select
                size="sm"
                disabled={!sr.islandSync}
                ariaLabel={isZh ? '分心轻提醒阈值' : 'Drift Nudge Delay'}
                value={String(sr.driftNudgeMins)}
                onChange={(v) =>
                  mutate((d) => {
                    d.screenRecord.driftNudgeMins = Number(v);
                  })
                }
                options={[
                  { value: '0', label: isZh ? '关闭提醒' : 'Off' },
                  { value: '5', label: isZh ? '5 分钟' : '5 min' },
                  { value: '10', label: isZh ? '10 分钟' : '10 min' },
                  { value: '15', label: isZh ? '15 分钟' : '15 min' },
                  { value: '20', label: isZh ? '20 分钟' : '20 min' },
                  { value: '30', label: isZh ? '30 分钟' : '30 min' },
                ]}
              />
            </div>
          </div>
        </div>
      </section>

      {/* 区块 4：系统多轨记录项目（与 时间轴 → 系统 实时同步） */}
      <section className="st-settings-section">
        <div className="st-settings-section__head">
          <h2 className="st-settings-section__title">{isZh ? '系统多轨记录项目' : 'System Telemetry Tracks'}</h2>
          <span className="st-settings-section__meta cn-numeric">
            {pulse.enabled ? `${activePulseCount}/9` : isZh ? '已关闭' : 'Off'}
          </span>
        </div>

        <div className="st-settings-group">
          <div className="st-settings-row">
            <div className="st-settings-row__txt">
              <strong>{isZh ? '记录系统性能与媒体轨迹' : 'Record System Tracks'}</strong>
              <span>{isZh ? '关闭或缺失读数时轨道保持留空，不会被当作 0' : 'Disabled or unavailable readings stay blank instead of 0'}</span>
            </div>
            <div className="st-settings-row__ctrl">
              <Switch
                checked={pulse.enabled}
                label={isZh ? '记录系统性能与媒体轨迹' : 'Record System Tracks'}
                onChange={(v) => void updatePulse({ enabled: v })}
              />
            </div>
          </div>

          {(
            [
              { key: 'activity', zh: '应用与窗口', en: 'Apps & windows', sub: isZh ? '前台应用与窗口标题' : 'Foreground apps & titles' },
              { key: 'idle', zh: '离开状态', en: 'Idle state', sub: isZh ? '无操作自动标记离开' : 'Mark away when idle' },
              { key: 'cpuMem', zh: 'CPU 与内存', en: 'CPU & memory', sub: isZh ? '处理器与内存占用' : 'Processor & RAM usage' },
              { key: 'gpuVram', zh: 'GPU 与显存', en: 'GPU & VRAM', sub: isZh ? '显卡负载与专用显存' : 'GPU load & video memory' },
              { key: 'netDisk', zh: '网络与磁盘', en: 'Network & disk', sub: isZh ? '网速与读写速率' : 'Network & disk throughput' },
              { key: 'audioOut', zh: '扬声器音量', en: 'Audio output', sub: isZh ? '系统播放输出电平' : 'System output level' },
              { key: 'audioIn', zh: '麦克风音量', en: 'Microphone level', sub: isZh ? '仅记录音量，不录音' : 'Level only, never records audio' },
              { key: 'media', zh: '正在播放', en: 'Now playing', sub: isZh ? '曲目、歌手与播放器' : 'Track, artist, and player' },
              { key: 'batteryPower', zh: '电池与供电', en: 'Battery & power', sub: isZh ? '电量与电源状态' : 'Charge level & adapter' },
            ] as { key: keyof PulseCollectConfig; zh: string; en: string; sub: string }[]
          ).map((item) => (
            <div key={item.key} className={`st-settings-row${!pulse.enabled ? ' is-dim' : ''}`}>
              <div className="st-settings-row__txt">
                <strong>{isZh ? item.zh : item.en}</strong>
                <span>{item.sub}</span>
              </div>
              <div className="st-settings-row__ctrl">
                <Switch
                  checked={Boolean(pulse[item.key])}
                  disabled={!pulse.enabled}
                  label={isZh ? item.zh : item.en}
                  onChange={(v) => void updatePulse({ [item.key]: v })}
                />
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
