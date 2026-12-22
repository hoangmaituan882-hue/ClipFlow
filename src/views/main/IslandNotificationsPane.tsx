// 灵动岛「提醒与免打扰」双栏可视化配置面板（左栏分组折叠 + 右栏实时灵动岛弹窗预览 + 最近提醒记录）
// 设计与交互移植并适配自 Mystic-Stars/echo `notifications.slint` + `notifications/view.rs`。

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Bell,
  ChevronDown,
  Clock3,
  CloudRain,
  Coffee,
  Eye,
  Hourglass,
  MonitorOff,
  Moon,
  Play,
  Plus,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { screenRecord } from '@/lib/ipc';
import type {
  AppUsageLimit,
  IslandDndStatus,
  IslandStyle,
  ReminderHistoryEntry,
  ScreenTimeNotificationSettings,
  Settings,
} from '@/lib/types';
import { Button, Collapsible, Select, Switch } from '@/ui/controls';
import { notify } from '@/ui/overlays';

const SEDENTARY_OPTIONS = [30, 40, 45, 50, 60, 75, 90, 120];
const BREAK_OPTIONS = [3, 5, 10, 15];
const EYE_OPTIONS = [15, 20, 30, 45, 60];
const DRIFT_OPTIONS = [0, 5, 10, 15, 20, 30];
const LIMIT_OPTIONS = [15, 30, 45, 60, 90, 120, 180, 240, 360];
const DEFER_OPTIONS = [10, 15, 30, 60, 120];

const LATE_TIME_OPTIONS = [
  '22:00',
  '22:30',
  '23:00',
  '23:30',
  '00:00',
  '00:30',
  '01:00',
  '01:30',
  '02:00',
];

const QUIET_HOUR_OPTIONS = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, '0')}:00`);

let pendingNotificationsTab = false;

export function requestIslandNotificationsTab(): void {
  pendingNotificationsTab = true;
  window.dispatchEvent(new CustomEvent('clipflow:island-studio-notifications'));
}

export function consumeIslandNotificationsTab(): boolean {
  if (!pendingNotificationsTab) return false;
  pendingNotificationsTab = false;
  return true;
}

export const DEFAULT_SR_NOTIFICATIONS: ScreenTimeNotificationSettings = {
  sedentaryEnabled: true,
  sedentaryMinutes: 50,
  sedentaryBreakMinutes: 5,
  eyeEnabled: false,
  eyeIntervalMinutes: 20,
  lateNightEnabled: true,
  lateNightAfter: '00:30',
  appLimits: [],
  weeklyReportPrompt: true,
  dndWhenFullscreen: true,
  dndFollowFocusAssist: true,
  dndMaxDeferMinutes: 30,
  dndQuietHours: false,
  dndQuietStart: '23:00',
  dndQuietEnd: '07:00',
  dndDeferTimers: true,
};

type NotifKey =
  | 'sedentary'
  | 'eye'
  | 'late'
  | 'drift'
  | 'limits'
  | 'weekly'
  | 'islandSync'
  | 'replaceToasts'
  | 'weatherAlerts'
  | 'fullscreen'
  | 'focus'
  | 'quiet';

function fmtMinutes(m: number, isZh: boolean): string {
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (!isZh) {
    if (h > 0 && rem > 0) return `${h}h ${rem}m`;
    if (h > 0) return `${h}h`;
    return `${rem}m`;
  }
  if (h > 0 && rem > 0) return `${h} 小时 ${rem} 分`;
  if (h > 0) return `${h} 小时`;
  return `${rem} 分钟`;
}

function formatRelativeTime(tsMs: number, isZh: boolean): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 60) return isZh ? '刚刚' : 'Just now';
  if (diffSec < 3600) {
    const m = Math.floor(diffSec / 60);
    return isZh ? `${m} 分钟前` : `${m}m ago`;
  }
  const dt = new Date(tsMs);
  const now = new Date();
  const hm = `${dt.getHours()}:${String(dt.getMinutes()).padStart(2, '0')}`;
  if (dt.toDateString() === now.toDateString()) {
    return isZh ? `今天 ${hm}` : `Today ${hm}`;
  }
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  if (dt.toDateString() === yest.toDateString()) {
    return isZh ? `昨天 ${hm}` : `Yesterday ${hm}`;
  }
  return isZh ? `${dt.getMonth() + 1}月${dt.getDate()}日 ${hm}` : `${dt.getMonth() + 1}/${dt.getDate()} ${hm}`;
}

function historyIcon(kind: string) {
  switch (kind) {
    case 'eye':
      return Eye;
    case 'late_night':
      return Moon;
    case 'app_limit':
      return Hourglass;
    default:
      return Coffee;
  }
}

interface PreviewSpec {
  icon: typeof Coffee;
  tone: string;
  title: string;
  body: string;
  actions: { label: string; primary?: boolean; tint?: boolean }[];
  badge: string;
  note: string;
  enabled: boolean;
  canTestLive: boolean;
  liveKey: string;
}

function buildPreview(
  key: NotifKey,
  n: ScreenTimeNotificationSettings,
  settings: Settings,
  isZh: boolean,
): PreviewSpec {
  const sr = settings.screenRecord;
  const isl = settings.island;
  const driftMins = sr?.driftNudgeMins ?? 10;

  let spec: PreviewSpec;
  switch (key) {
    case 'eye':
      spec = {
        icon: Eye,
        tone: '#30d158',
        title: isZh ? '看看远处' : 'Look away for 20s',
        body: isZh ? '找个 6 米外的地方，远眺 20 秒' : 'Rest your eyes by looking 20 feet away for 20 seconds',
        actions: [
          { label: isZh ? '稍后' : 'Later' },
          { label: isZh ? '好的' : 'OK', primary: true },
        ],
        badge: '',
        note: isZh
          ? `连续活跃期间每 ${n.eyeIntervalMinutes} 分钟在灵动岛轻提一次`
          : `Nudges gently every ${n.eyeIntervalMinutes}m while active`,
        enabled: n.eyeEnabled,
        canTestLive: true,
        liveKey: 'eye',
      };
      break;
    case 'late':
      spec = {
        icon: Moon,
        tone: '#a78bfa',
        title: isZh ? '夜深了' : 'Getting late',
        body: isZh
          ? `已经过了 ${n.lateNightAfter}，忙完手头这件就早点休息吧`
          : `Past ${n.lateNightAfter}. Consider wrapping up for the night`,
        actions: [
          { label: isZh ? '稍后' : 'Later' },
          { label: isZh ? '知道了' : 'Got it', primary: true },
        ],
        badge: '',
        note: isZh
          ? `过了 ${n.lateNightAfter} 仍在使用电脑时提醒，每晚一次`
          : `Fires once per night when active after ${n.lateNightAfter}`,
        enabled: n.lateNightEnabled,
        canTestLive: true,
        liveKey: 'late',
      };
      break;
    case 'drift':
      spec = {
        icon: RotateCcw,
        tone: '#ff7a61',
        title: isZh ? `已刷视频 ${driftMins || 10} 分钟` : `Drifting for ${driftMins || 10}m`,
        body: isZh ? 'bilibili.com · 要不要切回刚才的心流窗口？' : 'bilibili.com · Jump back to your last focus window?',
        actions: [
          { label: isZh ? '切回' : 'Back', tint: true },
          { label: '15m' },
          { label: isZh ? '不算' : 'OK' },
        ],
        badge: '',
        note:
          driftMins > 0
            ? isZh
              ? `连续停留在娱乐/分心类应用达到 ${driftMins} 分钟时在灵动岛温和轻提`
              : `Gently nudges after ${driftMins}m in distraction apps`
            : isZh
              ? '分心轻提已关闭；开启后会在娱乐应用停留超时时弹出切回按钮'
              : 'Drift nudge is off; set a minute threshold to enable',
        enabled: driftMins > 0 && (sr?.islandSync ?? true),
        canTestLive: false,
        liveKey: 'sedentary',
      };
      break;
    case 'limits': {
      const first = n.appLimits[0];
      const appName = first?.displayName || first?.exeKey.replace(/\.exe$/i, '') || 'Chrome';
      const lim = first?.minutesPerDay ?? 60;
      const used = Math.max(1, Math.round(lim * 0.8));
      const left = Math.max(1, lim - used);
      spec = {
        icon: Hourglass,
        tone: '#ff9f0a',
        title: isZh ? `${appName} 今天用了 ${fmtMinutes(used, true)}` : `${appName} used ${fmtMinutes(used, false)} today`,
        body: isZh ? `离给自己定的额度还有 ${left} 分钟` : `${left}m left before today's daily limit`,
        actions: [{ label: isZh ? '知道了' : 'Got it', primary: true }],
        badge: '',
        note: first
          ? isZh
            ? '应用达到每日额度的 80% 和 100% 时各在灵动岛轻提一次'
            : 'Nudges once at 80% and once at 100% of daily limit'
          : isZh
            ? '示例预览：展开左侧可从已记录应用中添加每日额度'
            : 'Sample preview: expand on the left to add an app daily limit',
        enabled: n.appLimits.length === 0 || n.appLimits.some((l) => l.enabled),
        canTestLive: true,
        liveKey: 'limits',
      };
      break;
    }
    case 'weekly':
      spec = {
        icon: Sparkles,
        tone: '#f27a3e',
        title: isZh ? '上周周报已准备好' : 'Last week’s report is ready',
        body: isZh ? '周一好，打开屏幕时间即可回顾上周的时间与键鼠印记' : 'Happy Monday! Open Screen Time to review last week’s highlights',
        actions: [{ label: isZh ? '查看周报' : 'Open Report', primary: true }],
        badge: '',
        note: isZh
          ? '每周一首次打开屏幕时间（完整或简洁模式）时自动弹窗提示查看上周周报'
          : 'Automatically prompts to view last week’s report on Monday when opening Screen Time',
        enabled: n.weeklyReportPrompt,
        canTestLive: true,
        liveKey: 'weekly',
      };
      break;
    case 'islandSync':
      spec = {
        icon: Sparkles,
        tone: '#5e5ce6',
        title: isZh ? '深度心流 · VS Code' : 'Deep Flow · VS Code',
        body: isZh ? '已专注 42 分钟 · 今日专注率 78%' : '42m continuous flow · 78% focus today',
        actions: [{ label: isZh ? '歇 15m' : 'Break' }],
        badge: '',
        note: isZh
          ? '将当前屏幕专注状态、分心轻提和休息倒计时实时同步到顶部灵动岛'
          : 'Syncs active focus state, drift nudges, and rest countdowns to Dynamic Island',
        enabled: sr?.islandSync ?? true,
        canTestLive: false,
        liveKey: 'sedentary',
      };
      break;
    case 'replaceToasts':
      spec = {
        icon: Bell,
        tone: '#38bdf8',
        title: isZh ? '便签定时提醒 · 下午三点评审' : 'Note Reminder · 3 PM Review',
        body: isZh ? '来自边缘便签的定时提醒，直接从灵动岛轻弹' : 'Scheduled note reminder delivered smoothly from Dynamic Island',
        actions: [
          { label: '+5m' },
          { label: isZh ? '完成' : 'Done', primary: true },
        ],
        badge: '',
        note: isZh
          ? '用灵动岛胶囊接管便签定时提醒与 ClipFlow 状态通知，不弹杂乱系统框'
          : 'Routes note reminders and app notices through Dynamic Island banners',
        enabled: isl?.replaceToasts ?? true,
        canTestLive: false,
        liveKey: 'sedentary',
      };
      break;
    case 'weatherAlerts':
      spec = {
        icon: CloudRain,
        tone: '#38bdf8',
        title: isZh ? '短临降水提醒 · 约 35 分钟后有雨' : 'Rain Alert · Rain in ~35m',
        body: isZh ? '出门记得带伞 · 灵动岛单次轻提不重复打扰' : 'Bring an umbrella · Shown once without repeat nagging',
        actions: [{ label: isZh ? '好的' : 'OK', primary: true }],
        badge: '',
        note: isZh
          ? '未来 2 小时短临降水或气象灾害预警时由灵动岛轻柔提示'
          : 'Alerts on imminent rain within 2h or official severe weather warnings',
        enabled: Boolean(isl?.weatherRainAlerts ?? true) || Boolean(isl?.weatherWarnings ?? true),
        canTestLive: false,
        liveKey: 'sedentary',
      };
      break;
    case 'fullscreen':
      spec = {
        icon: Coffee,
        tone: '#ff8a4c',
        title: isZh ? '起来动一动' : 'Time to stretch',
        body: isZh
          ? `已经连续活跃了 ${fmtMinutes(n.sedentaryMinutes, true)}，喝口水看看窗外吧`
          : `Active for ${fmtMinutes(n.sedentaryMinutes, false)}. Take a quick stretch`,
        actions: [
          { label: isZh ? '稍后' : 'Later' },
          { label: isZh ? '好的' : 'OK', primary: true },
        ],
        badge: isZh ? '全屏推迟中' : 'Deferred in Fullscreen',
        note: isZh
          ? `全屏游戏、看视频或 PPT 演示时自动暂缓提醒，退出后再补弹；超过 ${fmtMinutes(n.dndMaxDeferMinutes, true)} 自动作废防止轰炸`
          : `Defers alerts during fullscreen games/videos/presentations and expires after ${fmtMinutes(n.dndMaxDeferMinutes, false)}`,
        enabled: n.dndWhenFullscreen,
        canTestLive: true,
        liveKey: 'fullscreen',
      };
      break;
    case 'focus':
      spec = {
        icon: ShieldAlert,
        tone: '#ff8a4c',
        title: isZh ? '歇一会儿吧' : 'Take a short break',
        body: isZh ? '系统处于安静时间时自动暂缓灵动岛弹窗打扰' : 'Automatically pauses Island banners during Windows quiet time',
        actions: [{ label: isZh ? '好的' : 'OK', primary: true }],
        badge: isZh ? '系统安静时间' : 'Quiet Time',
        note: isZh
          ? '检测到 Windows 系统安静时间 / 演示通知抑制状态时，自动延后非紧急提醒'
          : 'Respects Windows shell quiet time and defers non-urgent nudges',
        enabled: n.dndFollowFocusAssist,
        canTestLive: false,
        liveKey: 'fullscreen',
      };
      break;
    case 'quiet':
      spec = {
        icon: Moon,
        tone: '#a78bfa',
        title: isZh ? '安静时段免打扰' : 'Quiet Hours Active',
        body: isZh
          ? `${n.dndQuietStart} – ${n.dndQuietEnd} 之间不弹提醒横幅`
          : `No reminder banners between ${n.dndQuietStart} and ${n.dndQuietEnd}`,
        actions: [{ label: isZh ? '好的' : 'OK', primary: true }],
        badge: isZh ? '安静时段' : 'Quiet Hours',
        note: isZh
          ? `${n.dndQuietStart} – ${n.dndQuietEnd} 期间静默暂缓全部健康提醒`
          : `Suppresses health reminders from ${n.dndQuietStart} to ${n.dndQuietEnd}`,
        enabled: n.dndQuietHours,
        canTestLive: false,
        liveKey: 'late',
      };
      break;
    case 'sedentary':
    default:
      spec = {
        icon: Coffee,
        tone: '#ff8a4c',
        title: isZh ? '起来动一动' : 'Time to stretch',
        body: isZh
          ? `已经连续活跃了 ${fmtMinutes(n.sedentaryMinutes, true)}，肩膀放松一下，会舒服一点`
          : `Active for ${fmtMinutes(n.sedentaryMinutes, false)}. Relax your shoulders and walk around`,
        actions: [
          { label: isZh ? '歇 15m' : '15m', tint: true },
          { label: isZh ? '稍后' : 'Later' },
          { label: isZh ? '好的' : 'OK', primary: true },
        ],
        badge: '',
        note: isZh
          ? `连续活跃 ${fmtMinutes(n.sedentaryMinutes, true)}、期间未离开 ${n.sedentaryBreakMinutes} 分钟以上时在灵动岛轻提`
          : `Nudges after ${n.sedentaryMinutes}m active without a ${n.sedentaryBreakMinutes}m+ break`,
        enabled: n.sedentaryEnabled,
        canTestLive: true,
        liveKey: 'sedentary',
      };
      break;
  }

  if (!spec.enabled) {
    spec.badge = isZh ? '已关闭' : 'Off';
    spec.note = isZh ? `这项现在是关闭的。开启后：${spec.note}` : `Currently off. When enabled: ${spec.note}`;
  }
  return spec;
}

export function IslandNotificationsPane({
  settings,
  set,
  style,
  glass,
}: {
  settings: Settings;
  set: (mutate: (draft: Settings) => void) => void;
  style: IslandStyle;
  glass: boolean;
}) {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const qc = useQueryClient();

  const notif: ScreenTimeNotificationSettings = useMemo(
    () => ({
      ...DEFAULT_SR_NOTIFICATIONS,
      ...(settings.screenRecord?.notifications ?? {}),
    }),
    [settings.screenRecord?.notifications],
  );

  const [selected, setSelected] = useState<NotifKey>('sedentary');
  const [expanded, setExpanded] = useState<NotifKey | null>('sedentary');
  const [pickerExe, setPickerExe] = useState('');
  const [testing, setTesting] = useState(false);

  const historyQuery = useQuery({
    queryKey: ['sr-reminder-history'],
    queryFn: () => screenRecord.reminderHistory(),
    staleTime: 10_000,
  });

  const dndQuery = useQuery({
    queryKey: [
      'sr-dnd-status',
      notif.dndWhenFullscreen,
      notif.dndFollowFocusAssist,
      notif.dndQuietHours,
      notif.dndQuietStart,
      notif.dndQuietEnd,
    ],
    queryFn: () => screenRecord.dndStatus(),
    staleTime: 5_000,
    refetchInterval: 15_000,
  });

  useEvent('island-dnd-changed', (next: IslandDndStatus) => {
    qc.setQueryData(
      [
        'sr-dnd-status',
        notif.dndWhenFullscreen,
        notif.dndFollowFocusAssist,
        notif.dndQuietHours,
        notif.dndQuietStart,
        notif.dndQuietEnd,
      ],
      next,
    );
  });

  useEvent('screen-record-changed', (scope) => {
    if (scope === 'reminder') {
      void qc.invalidateQueries({ queryKey: ['sr-reminder-history'] });
    }
  });

  const dnd = dndQuery.data;
  const dndPillText = useMemo(() => {
    if (!dnd) return null;
    const reasons: string[] = [];
    if (dnd.presentation) reasons.push(isZh ? '演示模式' : 'Presentation');
    else if (dnd.fullscreen) reasons.push(isZh ? '全屏中' : 'Fullscreen');
    if (dnd.focusAssist) reasons.push(isZh ? '系统安静时间' : 'Quiet Time');
    if (dnd.quietHours) reasons.push(isZh ? '安静时段' : 'Quiet Hours');
    if (!dnd.active) {
      return isZh ? '当前正常推送' : 'Delivering normally';
    }
    const base = reasons.length > 0 ? reasons.join(' · ') : isZh ? '免打扰生效中' : 'DND active';
    if (dnd.pendingCount > 0) {
      return isZh ? `${base} · 待补发 ${dnd.pendingCount} 条` : `${base} · ${dnd.pendingCount} queued`;
    }
    return isZh ? `${base} · 自动暂缓中` : `${base} · Deferring`;
  }, [dnd, isZh]);

  const appsQuery = useQuery({
    queryKey: ['sr-apps-for-limits'],
    queryFn: () => screenRecord.appsSummary(),
    staleTime: 60_000,
  });

  const setNotif = (mutate: (n: ScreenTimeNotificationSettings) => void) => {
    set((d) => {
      if (!d.screenRecord.notifications) {
        d.screenRecord.notifications = { ...DEFAULT_SR_NOTIFICATIONS, appLimits: [] };
      }
      mutate(d.screenRecord.notifications);
    });
  };

  const selectRow = (key: NotifKey, expandable = false) => {
    setSelected(key);
    if (expandable) {
      setExpanded((cur) => (cur === key ? null : key));
    }
  };

  const preview = useMemo(
    () => buildPreview(selected, notif, settings, isZh),
    [selected, notif, settings, isZh],
  );

  const availableApps = useMemo(() => {
    const existing = new Set(notif.appLimits.map((l) => l.exeKey.toLowerCase()));
    return (appsQuery.data ?? [])
      .map((entry) => entry.app)
      .filter((a) => a.exeKey && !existing.has(a.exeKey.toLowerCase()))
      .slice(0, 40);
  }, [appsQuery.data, notif.appLimits]);

  const handleAddLimit = (rawExe?: string) => {
    const target = (rawExe ?? pickerExe).trim();
    if (!target) return;
    const normalized = target.toLowerCase();
    if (notif.appLimits.some((l) => l.exeKey.toLowerCase() === normalized)) {
      notify.info(isZh ? '该应用已在额度列表中' : 'App already has a limit');
      return;
    }
    const matched = (appsQuery.data ?? []).find((entry) => entry.app.exeKey.toLowerCase() === normalized)?.app;
    const nextItem: AppUsageLimit = {
      exeKey: normalized,
      displayName: matched?.displayName || target.replace(/\.exe$/i, ''),
      minutesPerDay: 60,
      enabled: true,
    };
    setNotif((n) => {
      n.appLimits = [...(n.appLimits ?? []), nextItem];
    });
    setPickerExe('');
  };

  const handleTestLive = async () => {
    if (testing) return;
    setTesting(true);
    try {
      await screenRecord.reminderPreview(preview.liveKey);
      notify.success(isZh ? '已在顶部灵动岛试弹一次预览' : 'Preview popped on Dynamic Island');
    } catch (err) {
      notify.error(err);
    } finally {
      setTesting(false);
    }
  };

  const handleClearHistory = async () => {
    try {
      await screenRecord.reminderClearHistory();
      void qc.invalidateQueries({ queryKey: ['sr-reminder-history'] });
      notify.success(isZh ? '已清空提醒记录' : 'Reminder history cleared');
    } catch (err) {
      notify.error(err);
    }
  };

  const PreviewIcon = preview.icon;
  const isFloating = style === 'floating';
  const historyList: ReminderHistoryEntry[] = historyQuery.data ?? [];

  const renderRow = (opts: {
    id: NotifKey;
    icon: typeof Coffee;
    title: string;
    desc: string;
    expandable?: boolean;
    checked?: boolean;
    onToggle?: (v: boolean) => void;
    children?: React.ReactNode;
  }) => {
    const Icon = opts.icon;
    const isSel = selected === opts.id;
    const isExp = Boolean(opts.expandable && expanded === opts.id);
    return (
      <div className={`ist-notif-row${isSel ? ' is-selected' : ''}`} key={opts.id}>
        <div
          className="ist-notif-row__head"
          role="button"
          tabIndex={0}
          onClick={() => selectRow(opts.id, opts.expandable)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              selectRow(opts.id, opts.expandable);
            }
          }}
        >
          <span className={`ist-notif-row__ico${isSel ? ' is-selected' : ''}`}>
            <Icon size={16} strokeWidth={1.9} />
          </span>
          <div className="ist-notif-row__text">
            <div className="ist-notif-row__title">{opts.title}</div>
            <div className="ist-notif-row__desc">{opts.desc}</div>
          </div>
          <div
            className="ist-notif-row__tail"
            onClick={(e) => e.stopPropagation()}
          >
            {opts.expandable && (
              <button
                type="button"
                className={`ist-notif-row__chev${isExp ? ' is-open' : ''}`}
                aria-label={isZh ? '展开参数' : 'Expand'}
                onClick={() => selectRow(opts.id, true)}
              >
                <ChevronDown size={15} strokeWidth={2} />
              </button>
            )}
            {typeof opts.checked === 'boolean' && opts.onToggle && (
              <Switch
                checked={opts.checked}
                onChange={(v) => {
                  setSelected(opts.id);
                  opts.onToggle?.(v);
                }}
                label={opts.title}
              />
            )}
          </div>
        </div>
        {opts.expandable && opts.children && (
          <Collapsible open={isExp}>
            <div className="ist-notif-row__body">{opts.children}</div>
          </Collapsible>
        )}
      </div>
    );
  };

  return (
    <div className="ist-notif-grid">
      {/* 左栏：分组配置（Echo 风格手风琴行） */}
      <div className="ist-notif-left">
        <section className="ist-notif-group">
          <h3 className="ist-notif-group__title">{isZh ? '提醒' : 'Reminders'}</h3>
          <div className="ist-notif-card">
            {renderRow({
              id: 'sedentary',
              icon: Coffee,
              title: isZh ? '久坐' : 'Sedentary',
              desc: isZh
                ? `连续活跃 ${fmtMinutes(notif.sedentaryMinutes, true)} 后，提醒你起来走走`
                : `Nudge after ${fmtMinutes(notif.sedentaryMinutes, false)} continuous activity`,
              expandable: true,
              checked: notif.sedentaryEnabled,
              onToggle: (v) => setNotif((n) => void (n.sedentaryEnabled = v)),
              children: (
                <div className="ist-notif-subgrid">
                  <div className="ist-notif-subrow">
                    <span>{isZh ? '提醒间隔' : 'Interval'}</span>
                    <Select
                      value={String(notif.sedentaryMinutes)}
                      options={SEDENTARY_OPTIONS.map((m) => ({
                        value: String(m),
                        label: fmtMinutes(m, isZh),
                      }))}
                      onChange={(v) => setNotif((n) => void (n.sedentaryMinutes = Number(v)))}
                    />
                  </div>
                  <div className="ist-notif-subrow">
                    <span>{isZh ? '离开多久视为已休息' : 'Reset after away for'}</span>
                    <Select
                      value={String(notif.sedentaryBreakMinutes)}
                      options={BREAK_OPTIONS.map((m) => ({
                        value: String(m),
                        label: fmtMinutes(m, isZh),
                      }))}
                      onChange={(v) => setNotif((n) => void (n.sedentaryBreakMinutes = Number(v)))}
                    />
                  </div>
                </div>
              ),
            })}

            {renderRow({
              id: 'eye',
              icon: Eye,
              title: isZh ? '护眼 20-20-20' : 'Eye Care 20-20-20',
              desc: isZh
                ? `每 ${notif.eyeIntervalMinutes} 分钟，看 6 米外的地方 20 秒`
                : `Every ${notif.eyeIntervalMinutes}m, look 20 ft away for 20s`,
              expandable: true,
              checked: notif.eyeEnabled,
              onToggle: (v) => setNotif((n) => void (n.eyeEnabled = v)),
              children: (
                <div className="ist-notif-subrow">
                  <span>{isZh ? '间隔时间' : 'Interval'}</span>
                  <Select
                    value={String(notif.eyeIntervalMinutes)}
                    options={EYE_OPTIONS.map((m) => ({
                      value: String(m),
                      label: fmtMinutes(m, isZh),
                    }))}
                    onChange={(v) => setNotif((n) => void (n.eyeIntervalMinutes = Number(v)))}
                  />
                </div>
              ),
            })}

            {renderRow({
              id: 'late',
              icon: Moon,
              title: isZh ? '深夜' : 'Late Night',
              desc: isZh
                ? `过了 ${notif.lateNightAfter} 还在用电脑时，提醒你早点休息`
                : `Remind to rest if still active past ${notif.lateNightAfter}`,
              expandable: true,
              checked: notif.lateNightEnabled,
              onToggle: (v) => setNotif((n) => void (n.lateNightEnabled = v)),
              children: (
                <div className="ist-notif-subrow">
                  <span>{isZh ? '触发时刻' : 'Trigger time'}</span>
                  <Select
                    value={notif.lateNightAfter}
                    options={LATE_TIME_OPTIONS.map((tm) => ({ value: tm, label: tm }))}
                    onChange={(v) => setNotif((n) => void (n.lateNightAfter = v))}
                  />
                </div>
              ),
            })}

            {renderRow({
              id: 'drift',
              icon: RotateCcw,
              title: isZh ? '分心轻提' : 'Drift Nudge',
              desc:
                (settings.screenRecord?.driftNudgeMins ?? 10) > 0
                  ? isZh
                    ? `娱乐分心连续 ${settings.screenRecord.driftNudgeMins} 分钟后弹出切回心流按钮`
                    : `Offer one-click jump back after ${settings.screenRecord.driftNudgeMins}m drifting`
                  : isZh
                    ? '已关闭娱乐分心轻提'
                    : 'Distraction nudge is off',
              expandable: true,
              checked: (settings.screenRecord?.driftNudgeMins ?? 10) > 0,
              onToggle: (v) =>
                set((d) => {
                  d.screenRecord.driftNudgeMins = v ? 10 : 0;
                }),
              children: (
                <div className="ist-notif-subrow">
                  <span>{isZh ? '触发时长' : 'Threshold'}</span>
                  <Select
                    value={String(settings.screenRecord?.driftNudgeMins ?? 10)}
                    options={DRIFT_OPTIONS.map((m) => ({
                      value: String(m),
                      label: m === 0 ? (isZh ? '关闭' : 'Off') : fmtMinutes(m, isZh),
                    }))}
                    onChange={(v) =>
                      set((d) => {
                        d.screenRecord.driftNudgeMins = Number(v);
                      })
                    }
                  />
                </div>
              ),
            })}

            {renderRow({
              id: 'limits',
              icon: Hourglass,
              title: isZh ? '应用额度' : 'App Daily Limits',
              desc:
                notif.appLimits.length > 0
                  ? isZh
                    ? `已设置 ${notif.appLimits.length} 个应用上限，到 80% 和 100% 各提醒一次`
                    : `${notif.appLimits.length} app limits configured (80% & 100% nudges)`
                  : isZh
                    ? '给应用设每日上限，到 80% 和 100% 各提醒一次'
                    : 'Set per-app daily caps with gentle 80% & 100% nudges',
              expandable: true,
              children: (
                <div className="ist-notif-limits">
                  {notif.appLimits.map((item) => (
                    <div key={item.exeKey} className="ist-notif-limit-row">
                      <div className="ist-notif-limit-row__name">
                        <strong>{item.displayName || item.exeKey}</strong>
                        <span>{item.exeKey}</span>
                      </div>
                      <Select
                        value={String(item.minutesPerDay)}
                        options={LIMIT_OPTIONS.map((m) => ({
                          value: String(m),
                          label: fmtMinutes(m, isZh),
                        }))}
                        onChange={(v) =>
                          setNotif((n) => {
                            n.appLimits = n.appLimits.map((l) =>
                              l.exeKey === item.exeKey ? { ...l, minutesPerDay: Number(v) } : l,
                            );
                          })
                        }
                      />
                      <Switch
                        checked={item.enabled}
                        onChange={(v) =>
                          setNotif((n) => {
                            n.appLimits = n.appLimits.map((l) =>
                              l.exeKey === item.exeKey ? { ...l, enabled: v } : l,
                            );
                          })
                        }
                        label={item.displayName || item.exeKey}
                      />
                      <button
                        type="button"
                        className="ist-notif-icon-del"
                        aria-label={isZh ? '移除额度' : 'Remove limit'}
                        onClick={() =>
                          setNotif((n) => {
                            n.appLimits = n.appLimits.filter((l) => l.exeKey !== item.exeKey);
                          })
                        }
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                  <div className="ist-notif-limit-add">
                    {availableApps.length > 0 ? (
                      <Select
                        value={pickerExe}
                        options={[
                          { value: '', label: isZh ? '选择已记录的应用…' : 'Pick a tracked app…' },
                          ...availableApps.map((a) => ({
                            value: a.exeKey,
                            label: `${a.displayName} (${a.exeKey})`,
                          })),
                        ]}
                        onChange={(v) => {
                          if (v) handleAddLimit(v);
                        }}
                      />
                    ) : (
                      <div className="ist-notif-limit-manual">
                        <input
                          type="text"
                          value={pickerExe}
                          placeholder={isZh ? '输入程序名，例如 bilibili.exe' : 'e.g. chrome.exe'}
                          onChange={(e) => setPickerExe(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleAddLimit();
                          }}
                        />
                        <Button size="sm" icon={Plus} onClick={() => handleAddLimit()}>
                          {isZh ? '添加' : 'Add'}
                        </Button>
                      </div>
                    )}
                  </div>
                </div>
              ),
            })}
          </div>
        </section>

        <section className="ist-notif-group">
          <h3 className="ist-notif-group__title">{isZh ? '周报与灵动岛活动' : 'Weekly Report & Island'}</h3>
          <div className="ist-notif-card">
            {renderRow({
              id: 'weekly',
              icon: Sparkles,
              title: isZh ? '周一回响' : 'Monday Weekly Report',
              desc: isZh
                ? '每周一打开屏幕时间时自动弹窗提示查看上周周报'
                : 'Auto-prompts to view last week’s report on Monday when opening Screen Time',
              checked: notif.weeklyReportPrompt,
              onToggle: (v) => setNotif((n) => void (n.weeklyReportPrompt = v)),
            })}

            {renderRow({
              id: 'islandSync',
              icon: Clock3,
              title: isZh ? '屏幕时间同步到灵动岛' : 'Sync Screen Time to Island',
              desc: isZh
                ? '在灵动岛展示心流节奏、休息倒计时与健康提醒'
                : 'Show focus rhythm, rest breaks, and health nudges on Dynamic Island',
              checked: settings.screenRecord?.islandSync ?? true,
              onToggle: (v) => set((d) => void (d.screenRecord.islandSync = v)),
            })}

            {renderRow({
              id: 'replaceToasts',
              icon: Bell,
              title: isZh ? '接管便签与软件通知' : 'Route Note & App Notices',
              desc: isZh
                ? '便签定时提醒与提示横幅直接从灵动岛轻弹'
                : 'Deliver note triggers and app alerts through Dynamic Island',
              checked: settings.island?.replaceToasts ?? true,
              onToggle: (v) => set((d) => void (d.island.replaceToasts = v)),
            })}

            {renderRow({
              id: 'weatherAlerts',
              icon: CloudRain,
              title: isZh ? '天气短临与灾害预警' : 'Rain & Weather Warnings',
              desc: isZh
                ? '2 小时内短临降水或气象灾害预警时由灵动岛轻提'
                : 'Notify on imminent rain within 2h or official warnings',
              checked: Boolean(settings.island?.weatherRainAlerts ?? true) || Boolean(settings.island?.weatherWarnings ?? true),
              onToggle: (v) =>
                set((d) => {
                  d.island.weatherRainAlerts = v;
                  d.island.weatherWarnings = v;
                }),
            })}
          </div>
        </section>

        <section className="ist-notif-group">
          <div className="ist-notif-group__head">
            <h3 className="ist-notif-group__title">{isZh ? '免打扰' : 'Do Not Disturb'}</h3>
            {dndPillText && (
              <span className={`ist-notif-dnd-pill${dnd?.active ? ' is-active' : ''}`}>
                <i aria-hidden="true" />
                <span>{dndPillText}</span>
              </span>
            )}
          </div>
          <div className="ist-notif-card">
            {renderRow({
              id: 'fullscreen',
              icon: MonitorOff,
              title: isZh ? '全屏与演示时自动推迟' : 'Defer in Fullscreen & Presentation',
              desc: isZh
                ? `游戏、全屏视频或 PPT 演示期间暂缓弹窗，最多等 ${fmtMinutes(notif.dndMaxDeferMinutes, true)}`
                : `Defer banners during fullscreen games/videos/slides (max ${fmtMinutes(notif.dndMaxDeferMinutes, false)})`,
              expandable: true,
              checked: notif.dndWhenFullscreen,
              onToggle: (v) => setNotif((n) => void (n.dndWhenFullscreen = v)),
              children: (
                <div className="ist-notif-subgrid">
                  <div className="ist-notif-subrow">
                    <span>{isZh ? '最长推迟等待' : 'Max defer window'}</span>
                    <Select
                      value={String(notif.dndMaxDeferMinutes)}
                      options={DEFER_OPTIONS.map((m) => ({
                        value: String(m),
                        label: fmtMinutes(m, isZh),
                      }))}
                      onChange={(v) => setNotif((n) => void (n.dndMaxDeferMinutes = Number(v)))}
                    />
                  </div>
                  <div className="ist-notif-subrow">
                    <span>{isZh ? '计时器与便签在全屏时也静音延后' : 'Also defer timers & note chimes in fullscreen'}</span>
                    <Switch
                      checked={notif.dndDeferTimers}
                      onChange={(v) => setNotif((n) => void (n.dndDeferTimers = v))}
                      label={isZh ? '全屏静音延后计时器' : 'Defer timers in fullscreen'}
                    />
                  </div>
                </div>
              ),
            })}

            {renderRow({
              id: 'focus',
              icon: ShieldAlert,
              title: isZh ? '跟随系统安静时间' : 'Respect System Quiet Time',
              desc: isZh
                ? 'Windows 处于系统安静时间或演示抑制状态时自动暂缓提醒'
                : 'Defer alerts while Windows reports quiet notification state',
              checked: notif.dndFollowFocusAssist,
              onToggle: (v) => setNotif((n) => void (n.dndFollowFocusAssist = v)),
            })}

            {renderRow({
              id: 'quiet',
              icon: Moon,
              title: isZh ? '安静时段' : 'Quiet Hours',
              desc: notif.dndQuietHours
                ? isZh
                  ? `${notif.dndQuietStart} – ${notif.dndQuietEnd} 之间不弹提醒`
                  : `Paused ${notif.dndQuietStart} – ${notif.dndQuietEnd}`
                : isZh
                  ? '在指定时间段内静默暂缓健康提醒'
                  : 'Silence health reminders during scheduled hours',
              expandable: true,
              checked: notif.dndQuietHours,
              onToggle: (v) => setNotif((n) => void (n.dndQuietHours = v)),
              children: (
                <div className="ist-notif-subgrid">
                  <div className="ist-notif-subrow">
                    <span>{isZh ? '开始时间' : 'Start'}</span>
                    <Select
                      value={notif.dndQuietStart}
                      options={QUIET_HOUR_OPTIONS.map((tm) => ({ value: tm, label: tm }))}
                      onChange={(v) => setNotif((n) => void (n.dndQuietStart = v))}
                    />
                  </div>
                  <div className="ist-notif-subrow">
                    <span>{isZh ? '结束时间' : 'End'}</span>
                    <Select
                      value={notif.dndQuietEnd}
                      options={QUIET_HOUR_OPTIONS.map((tm) => ({ value: tm, label: tm }))}
                      onChange={(v) => setNotif((n) => void (n.dndQuietEnd = v))}
                    />
                  </div>
                </div>
              ),
            })}
          </div>
        </section>
      </div>

      {/* 右栏：Sticky 实时灵动岛弹窗预览 + 最近提醒记录 */}
      <aside className="ist-notif-right">
        <div className="ist-notif-preview-card">
          <div className="ist-notif-preview-head">
            <h3>{isZh ? '预览' : 'Preview'}</h3>
            {preview.canTestLive && (
              <button
                type="button"
                className="ist-notif-test-btn"
                disabled={testing}
                onClick={() => void handleTestLive()}
              >
                <Play size={11} strokeWidth={2.3} />
                <span>{isZh ? '试弹一次' : 'Test live'}</span>
              </button>
            )}
          </div>

          <div className="ist-notif-stage">
            {preview.badge && <span className="ist-notif-stage__badge">{preview.badge}</span>}
            <div
              className={`ist-notif-island${glass ? ' is-glass' : ''}${isFloating ? ' is-floating' : ''}${!preview.enabled ? ' is-dim' : ''}`}
              style={{ '--notif-tone': preview.tone } as React.CSSProperties}
            >
              <span className="ist-notif-island__glow" aria-hidden="true" />
              <span className="ist-notif-island__ico">
                <PreviewIcon size={17} strokeWidth={2.1} />
              </span>
              <div className="ist-notif-island__text">
                <strong>{preview.title}</strong>
                <span>{preview.body}</span>
              </div>
              <div className="ist-notif-island__acts">
                {preview.actions.map((a) => (
                  <span
                    key={a.label}
                    className={`ist-notif-island__btn${a.primary ? ' is-primary' : a.tint ? ' is-tint' : ''}`}
                  >
                    {a.label}
                  </span>
                ))}
              </div>
            </div>
          </div>

          <p className="ist-notif-preview-note">{preview.note}</p>
        </div>

        <div className="ist-notif-history-card">
          <div className="ist-notif-preview-head">
            <h3>{isZh ? '最近的提醒' : 'Recent Reminders'}</h3>
            {historyList.length > 0 && (
              <button type="button" className="ist-notif-clear-btn" onClick={() => void handleClearHistory()}>
                {isZh ? '清空' : 'Clear'}
              </button>
            )}
          </div>
          {historyList.length === 0 ? (
            <div className="ist-notif-history-empty">
              {isZh ? '还没有弹出过健康提醒，开启后记录会显示在这里' : 'No reminder history yet'}
            </div>
          ) : (
            <div className="ist-notif-history-list">
              {historyList.slice(0, 12).map((h, i) => {
                const HIcon = historyIcon(h.kind);
                return (
                  <div key={`${h.tsMs}-${i}`} className="ist-notif-history-item">
                    <span className="ist-notif-history-item__ico">
                      <HIcon size={14} strokeWidth={1.9} />
                    </span>
                    <div className="ist-notif-history-item__body">
                      <div className="ist-notif-history-item__top">
                        <strong>{h.title}</strong>
                        {h.deferred && (
                          <span className="ist-notif-history-item__tag">
                            {isZh ? '全屏延后' : 'Deferred'}
                          </span>
                        )}
                        <time>{formatRelativeTime(h.tsMs, isZh)}</time>
                      </div>
                      <p>{h.body}</p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
