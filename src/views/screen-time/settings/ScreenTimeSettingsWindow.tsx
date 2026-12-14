// 「屏幕时间 · 独立设置窗口」（window label: `screen-time-settings`）
// 架构遵循 Apple macOS Settings 规范：
// - 左栏：毛玻璃目录（顶部搜索框 + 实时录制状态摘要 + 分组目录与状态/异常微标 + 存储入口）
// - 右栏：纯底阅读画布 + 顶部原生标题栏 + 滚动显影边缘 + 6 个可视化设置分区与即时搜索视图

import '../privacy.css';
import '../screen-time.css';
import './screen-time-settings.css';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  Activity,
  Camera,
  HardDrive,
  Keyboard,
  Pause,
  Play,
  Search,
  Shield,
  Sparkles,
  Target,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useEvent } from '@/lib/events';
import { ocr, screenRecord } from '@/lib/ipc';
import { useLiveInvalidation } from '@/lib/queries';
import { useSettings, useSettingsStore } from '@/lib/settings';
import type { PulseCollectConfig, Settings } from '@/lib/types';
import { BrandMark } from '@/ui/BrandMark';
import { notify } from '@/ui/overlays';
import { TitleBar } from '@/ui/TitleBar';

import { todayDayKey } from '../format';
import { queryKeysForSettingsWindowChange } from '../useScreenTimeState';
import { fmtSize } from '../storage/storageModel';
import { ScreenTimeAiSettings } from './ScreenTimeAiSettings';
import {
  formatIntervalLabel,
  normalizeSettingsSection,
  searchSettingsEntries,
  type SettingsSectionId,
} from './settingsModel';
import {
  FocusIslandSettingsSection,
  PrivacySettingsSection,
  RecordingSettingsSection,
  ShortcutsSettingsSection,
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

const SECTION_LABELS: Record<SettingsSectionId, { zh: string; en: string }> = {
  recording: { zh: '录制与画质', en: 'Recording' },
  focus: { zh: '专注与灵动岛', en: 'Focus & Island' },
  privacy: { zh: '隐私与安全', en: 'Privacy' },
  ai: { zh: 'AI 与识别', en: 'AI & Recognition' },
  telemetry: { zh: '系统多轨', en: 'Telemetry' },
  shortcuts: { zh: '快捷键', en: 'Shortcuts' },
};

export default function ScreenTimeSettingsWindow() {
  const { i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const qc = useQueryClient();
  const settings = useSettings();
  const updateSettings = useSettingsStore((s) => s.update);
  useLiveInvalidation();

  const [section, setSection] = useState<SettingsSectionId>('recording');
  const [search, setSearch] = useState('');
  const [scrolled, setScrolled] = useState(false);
  const [windowInactive, setWindowInactive] = useState(() =>
    typeof document !== 'undefined' ? !document.hasFocus() : false,
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // 跨窗口同步：统一通过 queryKeysForSettingsWindowChange 按范围刷新（包含 pulse 变更同步 sr-pulse-config，P2-01）
  useEvent('screen-record-changed', (scope) => {
    for (const queryKey of queryKeysForSettingsWindowChange(scope)) {
      void qc.invalidateQueries({ queryKey });
    }
  });

  useEvent('navigate', (target) => {
    if (typeof target === 'string') {
      setSearch('');
      setSection(normalizeSettingsSection(target));
    }
  });

  useEffect(() => {
    const onFocus = () => setWindowInactive(false);
    const onBlur = () => setWindowInactive(true);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  // 切换分区时复位滚动与顶部显影
  useEffect(() => {
    setScrolled(false);
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [section, search]);

  // 快捷键：Ctrl/⌘+F 聚焦设置搜索；Esc 清空搜索或关闭设置窗口
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [data-radix-popper-content-wrapper]')) return;
      const active = document.activeElement as HTMLElement | null;
      if (search.trim()) {
        setSearch('');
        return;
      }
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) {
        active.blur();
        return;
      }
      void getCurrentWindow().close();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [search]);

  const liveTickQuery = useQuery({
    queryKey: ['sr-settings-live'],
    queryFn: () => screenRecord.liveTick(),
    refetchInterval: 4000,
  });

  const today = todayDayKey();
  const sidebarQuery = useQuery({
    queryKey: ['sr-settings-sidebar', today],
    queryFn: () => screenRecord.sidebarSummary(today),
    refetchInterval: 12000,
  });

  const pulseQuery = useQuery({
    queryKey: ['sr-pulse-config'],
    queryFn: () => screenRecord.pulseConfigGet(),
  });

  const aiHealthQuery = useQuery({
    queryKey: ['sr-ai-health'],
    queryFn: () => screenRecord.aiHealthSnapshot(),
    refetchInterval: 10000,
  });

  const ocrStatusQuery = useQuery({
    queryKey: ['ocr-status'],
    queryFn: ocr.status,
  });

  const searchHits = useMemo(() => searchSettingsEntries(search, isZh), [search, isZh]);

  const sr = settings?.screenRecord;
  const pulse = pulseQuery.data ?? DEFAULT_PULSE_CONFIG;
  const capturePaused = Boolean(liveTickQuery.data?.capturePaused);
  const privacyBlur = Boolean(liveTickQuery.data?.privacyBlur ?? sr?.privacyBlur);
  const isRecording = Boolean(sr?.enabled && sr?.captureEnabled && !capturePaused);

  const mutate = (fn: (draft: Settings) => void) => {
    void updateSettings(fn).catch(notify.error);
  };

  const handleToggleRecording = async () => {
    try {
      if (isRecording) {
        // 持久关闭抓帧即可，不叠加临时暂停态，保持持久开关与临时暂停语义分离（I8）
        await updateSettings((d) => {
          d.screenRecord.captureEnabled = false;
        });
      } else if (sr?.enabled && sr?.captureEnabled && capturePaused) {
        // 仅处于临时暂停时直接恢复抓帧
        await screenRecord.setPaused(false);
      } else {
        await updateSettings((d) => {
          d.screenRecord.enabled = true;
          d.screenRecord.captureEnabled = true;
        });
        await screenRecord.setPaused(false);
      }
      void qc.invalidateQueries({ queryKey: ['sr-settings-live'] });
    } catch (err) {
      notify.error(err);
    }
  };

  const handleTogglePrivacyBlur = () => {
    const next = !privacyBlur;
    void screenRecord
      .setPrivacyBlur(next)
      .then(() => qc.invalidateQueries({ queryKey: ['sr-settings-live'] }))
      .catch(notify.error);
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

  // 各目录项实时副状态与异常 ! 徽标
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

  const privacyNeedsAttention = Boolean(sr && (!sr.skipPrivateWindows || !sr.autoRedactSensitive));
  const aiHealth = aiHealthQuery.data;
  const ocrPrimary = sr?.ocrPrimaryEngine ?? 'auto';
  const sfReady = Boolean(ocrStatusQuery.data?.siliconflow);
  const aiNeedsAttention = Boolean(
    aiHealth?.circuitBreaker.tripped ||
      aiHealth?.chat.state === 'error' ||
      aiHealth?.moments.state === 'error' ||
      aiHealth?.ocr.state === 'error' ||
      ((ocrPrimary === 'siliconflow' || ocrPrimary === 'auto') && !sfReady),
  );

  const aiSub = aiHealth?.circuitBreaker.tripped
    ? isZh
      ? '限流冷却中'
      : 'Rate-limited'
    : (ocrPrimary === 'siliconflow' || ocrPrimary === 'auto') && !sfReady
      ? isZh
        ? '未配置密钥'
        : 'Key needed'
      : aiHealth?.ocrQueue.pending
        ? isZh
          ? `队列 ${aiHealth.ocrQueue.pending} 帧`
          : `${aiHealth.ocrQueue.pending} queued`
        : isZh
          ? '模型与 OCR'
          : 'Models & OCR';

  const navGroups: {
    titleZh: string;
    titleEn: string;
    items: {
      id: SettingsSectionId;
      icon: typeof Camera;
      sub?: string;
      warn?: boolean;
    }[];
  }[] = [
    {
      titleZh: '常规与体验',
      titleEn: 'General',
      items: [
        {
          id: 'recording',
          icon: Camera,
          sub: sr
            ? isRecording
              ? `${formatIntervalLabel(sr.captureIntervalSecs, isZh)} · ${(sr.imageFormat ?? 'webp').toUpperCase()}`
              : isZh
                ? '已暂停录制'
                : 'Capture paused'
            : undefined,
        },
        {
          id: 'focus',
          icon: Target,
          sub: sr
            ? isZh
              ? `目标 ${Math.round(sr.dailyFocusGoalMins / 60)}h${sr.islandSync ? ' · 灵动岛' : ''}`
              : `${Math.round(sr.dailyFocusGoalMins / 60)}h goal${sr.islandSync ? ' · Island' : ''}`
            : undefined,
        },
        {
          id: 'privacy',
          icon: Shield,
          sub: privacyNeedsAttention
            ? isZh
              ? '建议开启基础防护'
              : 'Guards off'
            : isZh
              ? '本地脱敏已保护'
              : 'Protected locally',
          warn: privacyNeedsAttention,
        },
      ],
    },
    {
      titleZh: '智能与识别',
      titleEn: 'Intelligence',
      items: [
        {
          id: 'ai',
          icon: Sparkles,
          sub: aiSub,
          warn: aiNeedsAttention,
        },
      ],
    },
    {
      titleZh: '系统与操作',
      titleEn: 'System',
      items: [
        {
          id: 'telemetry',
          icon: Activity,
          sub: pulse.enabled
            ? isZh
              ? `${activePulseCount}/9 条轨道开启`
              : `${activePulseCount}/9 tracks on`
            : isZh
              ? '已关闭'
              : 'Off',
        },
        {
          id: 'shortcuts',
          icon: Keyboard,
          sub: isZh ? '9 组快捷操作' : '9 shortcuts',
        },
      ],
    },
  ];

  const isSearching = search.trim().length > 0;

  return (
    <div
      className="st-window sts-win"
      data-window-inactive={windowInactive ? 'true' : 'false'}
    >
      {/* 左侧毛玻璃设置侧边栏 */}
      <aside className="sts-aside" data-tauri-drag-region>
        <div className="sts-search">
          <Search size={13} strokeWidth={1.7} className="sts-search__ico" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={isZh ? '搜索设置…' : 'Search'}
            aria-label={isZh ? '搜索屏幕时间设置' : 'Search Screen Time settings'}
          />
          {search && (
            <button
              type="button"
              className="sts-search__clear"
              aria-label={isZh ? '清除搜索' : 'Clear search'}
              onClick={() => setSearch('')}
            >
              <X size={11} />
            </button>
          )}
        </div>

        {/* 顶部实时身份状态块 */}
        <div className="sts-identity">
          <span className="sts-identity__badge" aria-hidden="true">
            <BrandMark size={17} />
          </span>
          <div className="sts-identity__meta">
            <strong className="cn-truncate">{isZh ? '屏幕时间' : 'Screen Time'}</strong>
            <span className="sts-identity__state">
              <i className={`sts-identity__dot${isRecording ? ' is-live' : ''}`} aria-hidden="true" />
              <span className="cn-truncate">
                {isRecording
                  ? isZh
                    ? '正在录制'
                    : 'Recording'
                  : isZh
                    ? '已暂停'
                    : 'Paused'}
              </span>
            </span>
          </div>
          <button
            type="button"
            className="sts-identity__btn"
            aria-label={isRecording ? (isZh ? '暂停录制' : 'Pause capture') : isZh ? '开始录制' : 'Start capture'}
            title={isRecording ? (isZh ? '暂停录制' : 'Pause capture') : isZh ? '开始录制' : 'Start capture'}
            onClick={() => void handleToggleRecording()}
          >
            {isRecording ? <Pause size={13} strokeWidth={1.8} /> : <Play size={13} strokeWidth={1.8} />}
          </button>
        </div>

        {/* 分组目录 */}
        <nav className="sts-nav" aria-label={isZh ? '设置分类' : 'Settings categories'}>
          {navGroups.map((group) => (
            <div key={group.titleEn} className="sts-nav-group">
              <div className="sts-nav-group__title">{isZh ? group.titleZh : group.titleEn}</div>
              {group.items.map((item) => {
                const IconComp = item.icon;
                const active = !isSearching && section === item.id;
                const meta = SECTION_LABELS[item.id];
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="sts-nav-item"
                    data-active={active}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => {
                      setSearch('');
                      setSection(item.id);
                    }}
                  >
                    <span className="sts-nav-item__ico" aria-hidden="true">
                      <IconComp size={15} strokeWidth={1.65} />
                    </span>
                    <span className="sts-nav-item__body">
                      <span className="sts-nav-item__label cn-truncate">{isZh ? meta.zh : meta.en}</span>
                      {item.sub && (
                        <span className={`sts-nav-item__sub cn-truncate${item.warn ? ' is-warn' : ''}`}>
                          {item.sub}
                        </span>
                      )}
                    </span>
                    {item.warn && (
                      <span
                        className="sts-nav-alert"
                        aria-label={isZh ? '需要处理' : 'Needs attention'}
                        title={item.sub}
                      >
                        !
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        {/* 底部直达存储与维护 */}
        <div className="sts-aside__foot">
          <button
            type="button"
            className="sts-foot-link"
            onClick={() => void screenRecord.openWindow('storage')}
          >
            <HardDrive size={14} strokeWidth={1.6} />
            <span className="cn-truncate">{isZh ? '存储与维护' : 'Storage'}</span>
            <span className="sts-foot-link__val cn-numeric">
              {fmtSize(sidebarQuery.data?.frameBytes ?? 0)}
            </span>
          </button>
        </div>
      </aside>

      {/* 右侧主画布 */}
      <main className="sts-main" data-scrolled={scrolled ? 'true' : 'false'}>
        <div className="sts-titlebar-wrap">
          <TitleBar />
        </div>

        <div
          ref={scrollRef}
          className="sts-scroll"
          onScroll={(e) => {
            const next = e.currentTarget.scrollTop > 4;
            setScrolled((prev) => (prev === next ? prev : next));
          }}
        >
          <div className="sts-content">
            {isSearching ? (
              <>
                <header className="sts-page-head">
                  <div className="sts-page-head__text">
                    <h1>{isZh ? '搜索结果' : 'Search Results'}</h1>
                    <p className="cn-numeric">
                      {isZh
                        ? `与「${search.trim()}」匹配 ${searchHits.length} 项设置`
                        : `${searchHits.length} matching setting(s) for “${search.trim()}”`}
                    </p>
                  </div>
                </header>
                <div className="sts-card">
                  {searchHits.length === 0 ? (
                    <div className="sts-search-empty">
                      {isZh ? '没有找到匹配的设置项，换个关键词试试。' : 'No matching settings found.'}
                    </div>
                  ) : (
                    searchHits.map((hit) => {
                      const secMeta = SECTION_LABELS[hit.section];
                      return (
                        <button
                          key={hit.id}
                          type="button"
                          className="sts-search-hit"
                          onClick={() => {
                            setSection(hit.section);
                            setSearch('');
                          }}
                        >
                          <div className="sts-row__txt">
                            <strong>{isZh ? hit.titleZh : hit.titleEn}</strong>
                            <span>{isZh ? hit.descZh : hit.descEn}</span>
                          </div>
                          <span className="sts-search-hit__tag">
                            {isZh ? secMeta.zh : secMeta.en}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </>
            ) : !settings || !sr ? null : (
              <>
                {section === 'recording' && (
                  <RecordingSettingsSection
                    settings={settings}
                    isRecording={isRecording}
                    onMutate={mutate}
                    onToggleRecording={handleToggleRecording}
                  />
                )}
                {section === 'focus' && (
                  <FocusIslandSettingsSection
                    settings={settings}
                    sidebarSummary={sidebarQuery.data}
                    liveTick={liveTickQuery.data}
                    onMutate={mutate}
                  />
                )}
                {section === 'privacy' && (
                  <PrivacySettingsSection
                    settings={settings}
                    privacyBlur={privacyBlur}
                    onMutate={mutate}
                    onTogglePrivacyBlur={handleTogglePrivacyBlur}
                  />
                )}
                {section === 'ai' && <ScreenTimeAiSettings />}
                {section === 'telemetry' && (
                  <TelemetrySettingsSection pulse={pulse} onUpdatePulse={updatePulse} />
                )}
                {section === 'shortcuts' && <ShortcutsSettingsSection />}
              </>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
