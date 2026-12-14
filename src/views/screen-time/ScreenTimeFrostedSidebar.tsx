import {
  Activity,
  AppWindow,
  ArrowLeft,
  Bot,
  Camera,
  CameraOff,
  ChevronDown,
  Clock,
  ExternalLink,
  Eye,
  EyeOff,
  FolderPlus,
  HardDrive,
  LayoutDashboard,
  PanelLeftClose,
  Pause,
  Play,
  Settings2,
  SlidersHorizontal,
  Star,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { screenRecord } from '@/lib/ipc';
import { useSettings, useSettingsStore } from '@/lib/settings';
import type { SidebarProjectRow } from '@/lib/types';
import { BrandMark } from '@/ui/BrandMark';
import { AnimatedValue, Collapsible } from '@/ui/controls';
import { notify } from '@/ui/overlays';

import { formatDuration, todayDayKey } from './format';
import { fmtSize } from './storage/storageModel';
import { type ScreenTimeTab, useScreenTime } from './useScreenTimeState';

interface ScreenTimeFrostedSidebarProps {
  embeddedInMain?: boolean;
  onBackToMainNav?: () => void;
}

const TIME_NAV_ITEMS: { id: ScreenTimeTab; icon: typeof LayoutDashboard }[] = [
  { id: 'overview', icon: LayoutDashboard },
  { id: 'timeline', icon: Clock },
  { id: 'apps', icon: AppWindow },
];

const MEMORY_NAV_ITEMS: { id: ScreenTimeTab; icon: typeof LayoutDashboard }[] = [
  { id: 'moments', icon: Activity },
  { id: 'favorites', icon: Star },
  { id: 'assistant', icon: Bot },
];

export function ScreenTimeFrostedSidebar({
  embeddedInMain = false,
  onBackToMainNav,
}: ScreenTimeFrostedSidebarProps) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();
  const settings = useSettings();
  const updateSettings = useSettingsStore((s) => s.update);
  const captureEnabled = Boolean(settings?.screenRecord?.enabled && settings?.screenRecord?.captureEnabled);
  const isRecordingLive = captureEnabled && !st.capturePaused;
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());

  const toggleVisualCapture = async () => {
    if (!settings) return;
    const next = !isRecordingLive;
    try {
      await updateSettings((draft) => {
        if (next) draft.screenRecord.enabled = true;
        draft.screenRecord.captureEnabled = next;
      });
      await screenRecord.setPaused(!next);
      notify.success(
        next
          ? isZh
            ? '已开始自动截图（仅存本机）'
            : 'Screen capture started (local only)'
          : isZh
            ? '已停止自动截图'
            : 'Screen capture stopped',
      );
    } catch (err) {
      notify.error(err);
    }
  };

  const summary = st.sidebarSummary;
  const totals = summary?.totals;
  const activeMs = totals?.activeMs ?? 0;
  const denom = Math.max(1, activeMs);
  const flowPct = ((totals?.flowMs ?? 0) / denom) * 100;
  const createPct = ((totals?.createMs ?? 0) / denom) * 100;
  const browsePct = ((totals?.browseMs ?? 0) / denom) * 100;
  const distractPct = ((totals?.distractMs ?? 0) / denom) * 100;

  const groupedProjects = useMemo(() => {
    const map = new Map<string, SidebarProjectRow[]>();
    for (const p of summary?.projects ?? []) {
      const list = map.get(p.groupName) ?? [];
      list.push(p);
      map.set(p.groupName, list);
    }
    return Array.from(map.entries());
  }, [summary?.projects]);

  const toggleGroup = (g: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      return next;
    });
  };

  return (
    <div className="st-sidebar">
      <div className="st-sidebar__top" data-tauri-drag-region>
        {embeddedInMain ? (
          <>
            <button
              type="button"
              className="st-back-btn"
              onClick={onBackToMainNav}
              data-tip={t('screenTime.backToMain')}
            >
              <ArrowLeft size={14} strokeWidth={1.75} />
              <span>{t('screenTime.backToMain')}</span>
            </button>
            <span style={{ flex: 1 }} data-tauri-drag-region />
            <button
              type="button"
              className="st-icon-btn"
              data-tip={t('screenTime.openStandalone')}
              aria-label={t('screenTime.openStandalone')}
              onClick={() => {
                const target =
                  st.tab === 'timeline'
                    ? st.timelineView
                    : st.tab === 'moments'
                      ? st.momentsView
                      : st.tab === 'settings' && st.settingsSection === 'ai'
                        ? 'ai-settings'
                        : st.tab;
                void screenRecord.openWindow(target);
              }}
            >
              <ExternalLink size={14} strokeWidth={1.6} />
            </button>
          </>
        ) : (
          <>
            <div className="st-sidebar__brand" data-tauri-drag-region>
              <span className="st-sidebar__logo" aria-hidden="true">
                <BrandMark size={14} />
              </span>
              <span className="st-sidebar__title" data-tauri-drag-region>
                {t('screenTime.title')}
              </span>
            </div>
            <span style={{ flex: 1, alignSelf: 'stretch' }} data-tauri-drag-region />
          </>
        )}
        <button
          type="button"
          className="st-icon-btn"
          data-tip={t('screenTime.toolbar.toggleSidebar')}
          aria-label={t('screenTime.toolbar.toggleSidebar')}
          onClick={() => st.setSidebarOpen(false)}
        >
          <PanelLeftClose size={15} strokeWidth={1.6} />
        </button>
      </div>

      {/* Trace 风格常驻 TODAY 占比条 */}
      <div className="st-today-bar-card">
        <div className="st-today-bar__head">
          <span className="st-today-bar__label">
            {st.dayKey === todayDayKey()
              ? t('screenTime.sidebar.todayBar')
              : st.dayKey.slice(5)}
          </span>
          <span className="st-today-bar__total cn-numeric">
            <AnimatedValue value={formatDuration(activeMs)} align="end" />
          </span>
        </div>
        <div className="st-today-bar__track" role="img" aria-label={`${Math.round(summary?.focusPct ?? 0)}%`}>
          {flowPct > 0 && (
            <span className="st-today-bar__seg" style={{ width: `${flowPct}%`, background: 'var(--st-flow)' }} />
          )}
          {createPct > 0 && (
            <span className="st-today-bar__seg" style={{ width: `${createPct}%`, background: 'var(--st-create)' }} />
          )}
          {browsePct > 0 && (
            <span className="st-today-bar__seg" style={{ width: `${browsePct}%`, background: 'var(--st-browse)' }} />
          )}
          {distractPct > 0 && (
            <span
              className="st-today-bar__seg"
              style={{ width: `${distractPct}%`, background: 'var(--st-distract)' }}
            />
          )}
        </div>
        <div className="st-today-bar__meta">
          <span>
            {t('screenTime.overview.focusRatio')}{' '}
            <strong className="cn-numeric" style={{ color: 'var(--st-ink)' }}>
              <AnimatedValue value={`${Math.round(summary?.focusPct ?? 0)}%`} />
            </strong>
          </span>
          {(summary?.unassignedCount ?? 0) > 0 && (
            <button
              type="button"
              style={{ fontSize: 11, color: 'var(--st-distract)', fontWeight: 600 }}
              onClick={() => st.navigate('activities')}
            >
              {t('screenTime.sidebar.unassigned')} {summary?.unassignedCount}
            </button>
          )}
        </div>
      </div>

      {/* 主导航：苹果 Finder/照片 风格 2 组 6 项 */}
      <nav className="st-sidebar__nav" aria-label={t('screenTime.title')}>
        <div className="st-section-head">
          <span>{isZh ? '时间' : 'Time'}</span>
        </div>
        {TIME_NAV_ITEMS.map(({ id, icon: Icon }) => (
          <button
            key={id}
            type="button"
            className="st-nav-item"
            data-active={st.tab === id && st.selectedProjectId === null}
            onClick={() => {
              st.setSelectedProjectId(null);
              st.setTab(id);
            }}
          >
            <Icon size={15} strokeWidth={1.5} />
            <span className="cn-truncate">{t(`screenTime.tabs.${id}`)}</span>
            {id === 'timeline' && (summary?.unassignedCount ?? 0) > 0 && (
              <span className="st-nav-badge cn-numeric">{summary?.unassignedCount}</span>
            )}
          </button>
        ))}

        <div className="st-section-head" style={{ marginTop: 8 }}>
          <span>{isZh ? '记忆' : 'Memory'}</span>
        </div>
        {MEMORY_NAV_ITEMS.map(({ id, icon: Icon }) => (
          <button
            key={id}
            type="button"
            className="st-nav-item"
            data-active={st.tab === id && st.selectedProjectId === null}
            onClick={() => {
              st.setSelectedProjectId(null);
              st.setTab(id);
            }}
          >
            <Icon size={15} strokeWidth={1.5} />
            <span className="cn-truncate">{t(`screenTime.tabs.${id}`)}</span>
          </button>
        ))}
      </nav>

      {/* 可折叠项目分组 */}
      <div className="st-sidebar__projects">
        <div className="st-section-head">
          <span>{t('screenTime.sidebar.projects')}</span>
          <button
            type="button"
            className="st-icon-btn"
            style={{ width: 22, height: 22 }}
            data-tip={t('screenTime.sidebar.newProject')}
            aria-label={t('screenTime.sidebar.newProject')}
            onClick={() => st.setProjectModalOpen(true)}
          >
            <FolderPlus size={13} strokeWidth={1.5} />
          </button>
        </div>

        {groupedProjects.length === 0 ? (
          <div style={{ padding: '6px 9px', fontSize: 12, color: 'var(--st-ink-3)' }}>
            {t('screenTime.sidebar.noProjects')}
          </div>
        ) : (
          groupedProjects.map(([group, rows]) => {
            const isClosed = collapsedGroups.has(group);
            return (
              <div key={group} style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                <button
                  type="button"
                  className="st-project-row"
                  style={{ height: 24, fontSize: 11.5, color: 'var(--st-ink-3)' }}
                  aria-expanded={!isClosed}
                  onClick={() => toggleGroup(group)}
                >
                  <span className="cn-chevron" data-open={!isClosed}>
                    <ChevronDown size={12} strokeWidth={1.5} />
                  </span>
                  <span className="st-project-name">{group}</span>
                </button>
                <Collapsible open={!isClosed}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                    {rows.map((proj) => (
                      <button
                        key={proj.id}
                        type="button"
                        className="st-project-row"
                        style={{ paddingLeft: 18 }}
                        data-active={st.selectedProjectId === proj.id}
                        onClick={() => {
                          st.setSelectedProjectId(st.selectedProjectId === proj.id ? null : proj.id);
                          st.navigate('activities');
                        }}
                      >
                        <span className="st-project-dot" style={{ background: proj.color }} />
                        <span className="st-project-name st-sensitive">{proj.name}</span>
                        <span className="st-project-dur cn-numeric">
                          {proj.todayMs > 0 ? formatDuration(proj.todayMs) : ''}
                        </span>
                      </button>
                    ))}
                  </div>
                </Collapsible>
              </div>
            );
          })
        )}
      </div>

      {/* 底部低频管理区（规则 · 存储 · 设置） */}
      <div className="st-sidebar__data">
        <button
          type="button"
          className="st-nav-item"
          data-active={st.tab === 'rules'}
          onClick={() => {
            st.setSelectedProjectId(null);
            st.setTab('rules');
          }}
        >
          <SlidersHorizontal size={15} strokeWidth={1.5} />
          <span className="cn-truncate">{t('screenTime.tabs.rules')}</span>
        </button>
        <button
          type="button"
          className="st-nav-item"
          data-active={st.tab === 'storage'}
          onClick={() => {
            st.setSelectedProjectId(null);
            st.setTab('storage');
          }}
        >
          <HardDrive size={15} strokeWidth={1.5} />
          <span className="cn-truncate">{t('screenTime.tabs.storage')}</span>
          <span className="st-nav-size cn-numeric">
            {fmtSize(summary?.frameBytes ?? 0)}
          </span>
        </button>
        <button
          type="button"
          className="st-nav-item"
          data-active={st.tab === 'settings'}
          onClick={() => {
            void screenRecord.openSettingsWindow('recording');
          }}
        >
          <Settings2 size={15} strokeWidth={1.5} />
          <span className="cn-truncate">{t('screenTime.tabs.settings')}</span>
        </button>
      </div>

      {/* 底部录制状态坞 */}
      <div className="st-dock">
        <span className={`st-dock__dot${!isRecordingLive ? ' is-paused' : ''}`} />
        <div className="st-dock__info">
          <span className="st-dock__status">
            {isRecordingLive
              ? isZh
                ? '正在录制'
                : 'Recording'
              : isZh
                ? '已暂停'
                : 'Paused'}
          </span>
          <span className="st-dock__app st-sensitive">
            {st.liveTick?.currentApp || summary?.currentApp || t('screenTime.toolbar.thisDevice')}
          </span>
        </div>
        <button
          type="button"
          className="st-icon-btn"
          data-active={isRecordingLive}
          data-tip={
            isRecordingLive
              ? isZh
                ? '自动截图：进行中（点击停止）'
                : 'Screen capture: On'
              : isZh
                ? '自动截图：已停止（点击开始）'
                : 'Screen capture: Off'
          }
          aria-label={isZh ? '开启或停止自动截图' : 'Toggle screen capture'}
          onClick={() => void toggleVisualCapture()}
        >
          {isRecordingLive ? <Camera size={14} strokeWidth={1.7} /> : <CameraOff size={14} strokeWidth={1.7} />}
        </button>
        <button
          type="button"
          className="st-icon-btn"
          data-active={st.privacyBlur}
          data-tip={t('screenTime.toolbar.privacyBlur')}
          aria-label={t('screenTime.toolbar.privacyBlur')}
          onClick={st.togglePrivacyBlur}
        >
          {st.privacyBlur ? <EyeOff size={14} strokeWidth={1.7} /> : <Eye size={14} strokeWidth={1.7} />}
        </button>
        {captureEnabled && (
          <button
            type="button"
            className="st-icon-btn"
            data-tip={
              st.capturePaused ? t('screenTime.toolbar.resumeCapture') : t('screenTime.toolbar.pauseCapture')
            }
            aria-label={
              st.capturePaused ? t('screenTime.toolbar.resumeCapture') : t('screenTime.toolbar.pauseCapture')
            }
            onClick={st.toggleCapturePaused}
          >
            {st.capturePaused ? <Play size={13} strokeWidth={1.8} /> : <Pause size={13} strokeWidth={1.8} />}
          </button>
        )}
      </div>
    </div>
  );
}
