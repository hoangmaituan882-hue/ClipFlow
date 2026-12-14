import {
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  PanelLeftOpen,
  Plus,
  Search,
  Sparkles,
} from 'lucide-react';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { DatePickerPopover } from './DatePickerPopover';
import { todayDayKey } from './format';
import { ScreenTimeSegmented } from './ScreenTimeSegmented';
import {
  type AppsViewMode,
  type MomentsSubView,
  type ScreenTimePeriod,
  type SettingsSubSection,
  type TimelineSubView,
  useScreenTime,
} from './useScreenTimeState';

export function ScreenTimeToolbar({
  forceShowSidebarBtn = false,
  inAppDetail = false,
  onExpandSidebar,
  onOpenRecall,
}: {
  forceShowSidebarBtn?: boolean;
  inAppDetail?: boolean;
  onExpandSidebar?: () => void;
  onOpenRecall?: (mode: 'search' | 'ask', instant?: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const isZh = i18n.language.startsWith('zh');
  const st = useScreenTime();

  const isToday = st.dayKey === todayDayKey();
  const showDateStepper =
    st.tab === 'overview' ||
    st.tab === 'timeline' ||
    (st.tab === 'moments' && st.momentsView === 'events');

  const showManualAdd =
    st.tab === 'overview' || (st.tab === 'timeline' && st.timelineView !== 'frames' && st.timelineView !== 'system');

  const dateLabel = useMemo(() => {
    const [y, m, d] = st.dayKey.split('-').map(Number);
    const dt = new Date(y || 2026, (m || 1) - 1, d || 1);
    if (st.tab === 'overview' && st.period === 'month') {
      return dt.toLocaleDateString(i18n.language, { year: 'numeric', month: 'long' });
    }
    if (st.tab === 'overview' && st.period === 'week') {
      const start = new Date(dt);
      start.setDate(dt.getDate() - 6);
      const a = start.toLocaleDateString(i18n.language, { month: 'short', day: 'numeric' });
      const b = dt.toLocaleDateString(i18n.language, { month: 'short', day: 'numeric' });
      return `${a} – ${b}`;
    }
    if (isToday) {
      const wd = dt.toLocaleDateString(i18n.language, { weekday: 'short' });
      return `${t('screenTime.toolbar.today')} · ${wd}`;
    }
    return dt.toLocaleDateString(i18n.language, { month: 'short', day: 'numeric', weekday: 'short' });
  }, [i18n.language, isToday, st.dayKey, st.period, st.tab, t]);

  const periodOptions = useMemo<{ value: ScreenTimePeriod; label: string }[]>(
    () => [
      { value: 'day', label: t('screenTime.periods.day') },
      { value: 'week', label: t('screenTime.periods.week') },
      { value: 'month', label: t('screenTime.periods.month') },
    ],
    [t],
  );

  const timelineOptions = useMemo<{ value: TimelineSubView; label: string }[]>(
    () => [
      { value: 'frames', label: t('screenTime.tabs.frames') },
      { value: 'calendar', label: t('screenTime.tabs.calendar') },
      { value: 'activities', label: t('screenTime.tabs.activities') },
      { value: 'system', label: t('screenTime.tabs.pulse') },
    ],
    [t],
  );

  const appsViewOptions = useMemo<{ value: AppsViewMode; label: string }[]>(
    () => [
      { value: 'list', label: isZh ? '列表' : 'List' },
      { value: 'grid', label: isZh ? '卡片' : 'Cards' },
    ],
    [isZh],
  );

  const momentsOptions = useMemo<{ value: MomentsSubView; label: string }[]>(
    () => [
      { value: 'events', label: isZh ? '事件流' : 'Events' },
      { value: 'life', label: t('screenTime.tabs.life') },
    ],
    [isZh, t],
  );

  const settingsOptions = useMemo<{ value: SettingsSubSection; label: string }[]>(
    () => [
      { value: 'recording', label: isZh ? '录制与隐私' : 'Recording' },
      { value: 'ai', label: isZh ? 'AI 与识别' : 'AI & Recognition' },
    ],
    [isZh],
  );

  const breadcrumb = useMemo<{ parent?: string; title: string }>(() => {
    switch (st.tab) {
      case 'apps':
        return {
          parent: isZh ? '时间' : 'Time',
          title: inAppDetail
            ? isZh
              ? `${t('screenTime.tabs.apps')} · 详情`
              : `${t('screenTime.tabs.apps')} · Detail`
            : t('screenTime.tabs.apps'),
        };
      case 'moments':
        return { parent: isZh ? '记忆' : 'Memory', title: t('screenTime.tabs.life') };
      case 'favorites':
        return { parent: isZh ? '记忆' : 'Memory', title: t('screenTime.tabs.favorites') };
      case 'assistant':
        return { parent: isZh ? '记忆' : 'Memory', title: t('screenTime.tabs.assistant') };
      case 'rules':
        return { title: t('screenTime.tabs.rules') };
      case 'storage':
        return { title: t('screenTime.tabs.storage') };
      case 'settings':
        return {
          parent: t('screenTime.tabs.settings'),
          title:
            st.settingsSection === 'ai'
              ? isZh
                ? 'AI 与识别'
                : 'AI & Recognition'
              : isZh
                ? '录制与隐私'
                : 'Recording & Privacy',
        };
      default:
        return { title: t('screenTime.title') };
    }
  }, [inAppDetail, isZh, st.settingsSection, st.tab, t]);

  const showOpenBtn = forceShowSidebarBtn || !st.sidebarOpen;

  return (
    <header className="st-toolbar-wrap" data-tauri-drag-region>
      <div className="st-toolbar" data-tauri-drag-region>
        {/* 左区：侧栏开关 + 当前页面的统一视图切换分段器 */}
        <div className="st-toolbar__left" data-tauri-drag-region>
          {showOpenBtn && (
            <button
              type="button"
              className="st-icon-btn"
              data-tip={t('screenTime.toolbar.toggleSidebar')}
              aria-label={t('screenTime.toolbar.toggleSidebar')}
              onClick={() => {
                st.setSidebarOpen(true);
                onExpandSidebar?.();
              }}
            >
              <PanelLeftOpen size={15} strokeWidth={1.5} />
            </button>
          )}

          {st.tab === 'overview' && (
            <ScreenTimeSegmented
              options={periodOptions}
              value={st.period}
              onChange={st.setPeriod}
              ariaLabel={t('screenTime.tabs.overview')}
            />
          )}

          {st.tab === 'timeline' && (
            <ScreenTimeSegmented
              options={timelineOptions}
              value={st.timelineView}
              onChange={st.setTimelineView}
              ariaLabel={t('screenTime.tabs.timeline')}
            />
          )}

          {st.tab === 'apps' && !inAppDetail && (
            <ScreenTimeSegmented
              options={appsViewOptions}
              value={st.appsView}
              onChange={st.setAppsView}
              ariaLabel={t('screenTime.tabs.apps')}
            />
          )}

          {st.tab === 'moments' && (
            <ScreenTimeSegmented
              options={momentsOptions}
              value={st.momentsView}
              onChange={st.setMomentsView}
              ariaLabel={t('screenTime.tabs.moments')}
            />
          )}

          {st.tab === 'settings' && (
            <ScreenTimeSegmented
              options={settingsOptions}
              value={st.settingsSection}
              onChange={st.setSettingsSection}
              ariaLabel={t('screenTime.tabs.settings')}
            />
          )}
        </div>

        {/* 中区：日期相关页显示统一日期步进 + 单层液态玻璃月历浮窗；非日期页显示简洁标题 */}
        <div className="st-toolbar__center" data-tauri-drag-region>
          {showDateStepper ? (
            <div className="st-date-stepper">
              <button
                type="button"
                className="st-icon-btn"
                style={{ width: 26, height: 26 }}
                aria-label={t('screenTime.toolbar.prevDay')}
                onClick={() => st.stepDate(-1)}
              >
                <ChevronLeft size={15} strokeWidth={1.5} />
              </button>
              <DatePickerPopover
                dayKey={st.dayKey}
                label={dateLabel}
                onSelect={st.setDayKey}
              />
              <button
                type="button"
                className="st-icon-btn"
                style={{ width: 26, height: 26 }}
                aria-label={t('screenTime.toolbar.nextDay')}
                onClick={() => st.stepDate(1)}
              >
                <ChevronRight size={15} strokeWidth={1.5} />
              </button>
            </div>
          ) : (
            <div className="st-toolbar__crumb" data-tauri-drag-region>
              {breadcrumb.parent && (
                <>
                  <span className="st-toolbar__crumb-parent">{breadcrumb.parent}</span>
                  <ChevronRight size={13} strokeWidth={1.5} className="st-toolbar__crumb-sep" />
                </>
              )}
              <strong className="st-toolbar__crumb-title">{breadcrumb.title}</strong>
            </div>
          )}
        </div>

        {/* 右区：上下文补录 + 防窥模糊 + 问记忆 / 搜索框 */}
        <div className="st-toolbar__right" data-tauri-drag-region>
          {showManualAdd && (
            <button
              type="button"
              className="st-pill-btn"
              onClick={() => st.setManualOpen(true)}
              data-tip={t('screenTime.manual.title')}
            >
              <Plus size={13.5} strokeWidth={1.75} />
              <span className="st-toolbar__label-hide">{t('screenTime.toolbar.addEntry')}</span>
            </button>
          )}

          <button
            type="button"
            className="st-icon-btn"
            data-active={st.privacyBlur}
            data-tip={t('screenTime.toolbar.privacyBlur')}
            aria-label={t('screenTime.toolbar.privacyBlur')}
            onClick={st.togglePrivacyBlur}
          >
            {st.privacyBlur ? <EyeOff size={15} strokeWidth={1.5} /> : <Eye size={15} strokeWidth={1.5} />}
          </button>

          {onOpenRecall && (
            <button
              type="button"
              className="st-pill-btn"
              onClick={() => onOpenRecall('ask')}
              data-tip={isZh ? '问记忆 / 瞬间搜画面 (Ctrl+K)' : 'Search & Ask Memory (Ctrl+K)'}
            >
              <Sparkles size={13} strokeWidth={1.6} style={{ color: 'var(--cn-accent)' }} />
              <span className="st-toolbar__label-hide">{isZh ? '问记忆' : 'Ask'}</span>
            </button>
          )}

          <label className="st-search-box">
            <Search size={13} strokeWidth={1.6} style={{ flex: 'none' }} />
            <input
              type="search"
              value={st.searchQuery}
              onChange={(e) => st.setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Enter' && onOpenRecall) {
                  e.preventDefault();
                  onOpenRecall('search', true);
                }
              }}
              placeholder={t('screenTime.toolbar.searchPlaceholder')}
              aria-label={t('screenTime.toolbar.searchPlaceholder')}
            />
          </label>
        </div>
      </div>
    </header>
  );
}
