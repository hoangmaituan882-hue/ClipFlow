// 软件输入归属排行（内嵌搜索框 + 8 格 sparkline + 键帽徽章 + 键盘 ↑↓ 切换 + 周堆叠柱状图，精准呼应参考图 3 左卡）、
// 高频按键直方图、以及 支持悬停联动点亮 TKL 键帽的高频快捷键组合卡。

import { AppWindow, BarChart3, Command, Layers, Search, X } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { assetUrl } from '@/lib/platform';
import type { InputReport } from '@/lib/types';
import { ZhHeading } from '@/lib/typography';

import { SoftSwapText } from './SoftSwapText';
import {
  appMonogram,
  formatActiveDuration,
  formatCompactCount,
  formatWristDistance,
  keyDisplayName,
  keyShortBadge,
} from './tklLayout';

const WEEKDAYS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

interface AppAttributionCardProps {
  report: InputReport;
  selectedAppId: string | null;
  onSelectApp: (appId: string | null) => void;
  selectedKeyCode: string | null;
  onClearKey: () => void;
  onJumpToDay?: (day: string) => void;
}

export const AppAttributionCard = memo(function AppAttributionCard({
  report,
  selectedAppId,
  onSelectApp,
  selectedKeyCode,
  onClearKey,
  onJumpToDay,
}: AppAttributionCardProps) {
  const { t } = useTranslation();
  const [search, setSearch] = useState('');
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // 按 `/` 快速聚焦软件搜索框（呼应参考图 3 左上角 `Search chords`）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === '/' &&
        !(e.target instanceof HTMLInputElement) &&
        !(e.target instanceof HTMLTextAreaElement)
      ) {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // 反向透视模式：某键位在各软件中的分布
  const keyBreakdown = useMemo(() => {
    if (!selectedKeyCode) return null;
    const stat = report.keys.find((k) => k.keyCode === selectedKeyCode);
    if (!stat) {
      return {
        total: 0,
        apps: [] as { appId: string; appName: string; count: number; icon: string | null }[],
      };
    }
    const iconByApp = new Map(report.apps.map((a) => [a.appId, a.appIcon]));
    return {
      total: stat.count,
      apps: stat.topApps.map((a) => ({
        ...a,
        icon: iconByApp.get(a.appId) ?? null,
      })),
    };
  }, [report.keys, report.apps, selectedKeyCode]);

  const filteredApps = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = q
      ? report.apps.filter(
          (a) => a.appName.toLowerCase().includes(q) || a.appId.toLowerCase().includes(q),
        )
      : report.apps;
    return list.slice(0, 7);
  }, [report.apps, search]);

  // 方向键 ↑ / ↓ 在当前列表内快速切换软件联动（呼应图 3 左下 `[↑][↓] to move`）
  const handleListKeyDown = (e: React.KeyboardEvent) => {
    if (selectedKeyCode || filteredApps.length === 0) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const curIdx = filteredApps.findIndex((a) => a.appId === selectedAppId);
    const nextIdx =
      e.key === 'ArrowDown'
        ? curIdx < 0
          ? 0
          : (curIdx + 1) % filteredApps.length
        : curIdx <= 0
          ? filteredApps.length - 1
          : curIdx - 1;
    const target = filteredApps[nextIdx];
    if (target) onSelectApp(target.appId);
  };

  const weeklyMax = useMemo(
    () => Math.max(1, ...report.weeklyStack.map((d) => d.totalKeys)),
    [report.weeklyStack],
  );
  const weeklySum = useMemo(
    () => report.weeklyStack.reduce((s, d) => s + d.totalKeys, 0),
    [report.weeklyStack],
  );

  return (
    <section
      className="is-card is-apps-card is-stagger-card"
      style={{ '--is-card-i': 2 } as React.CSSProperties}
      onKeyDown={handleListKeyDown}
    >
      <header className="is-card__head is-card__head--between">
        <div className="is-card__head-left">
          <span className="is-card__icon" aria-hidden="true">
            <AppWindow size={15} strokeWidth={1.7} />
          </span>
          <div className="is-card__titles">
            <ZhHeading as="h2" className="is-card__title">
              {selectedKeyCode
                ? t('inputStats.keyInAppsTitle', { key: keyDisplayName(selectedKeyCode) })
                : t('inputStats.appsTitle')}
            </ZhHeading>
            <p className="is-card__sub">
              {selectedKeyCode ? t('inputStats.keyInAppsSub') : t('inputStats.appsSub')}
            </p>
          </div>
        </div>
        {selectedKeyCode && (
          <button type="button" className="is-filter-chip is-filter-chip--key" onClick={onClearKey}>
            <span>{keyDisplayName(selectedKeyCode)}</span>
            <X size={11} strokeWidth={2.2} />
          </button>
        )}
      </header>

      {/* 参考图 3 左上角内嵌搜索框（含 `/` 快捷键键帽徽章） */}
      {!selectedKeyCode && report.apps.length > 0 && (
        <div className="is-search-box">
          <Search size={13} strokeWidth={1.9} className="is-search-box__ico" />
          <input
            ref={searchInputRef}
            type="text"
            className="is-search-box__input"
            placeholder={t('inputStats.searchAppsPlaceholder')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search ? (
            <button
              type="button"
              className="is-search-box__clear"
              onClick={() => setSearch('')}
              aria-label={t('common.close')}
            >
              <X size={11} strokeWidth={2.2} />
            </button>
          ) : (
            <kbd className="is-keychip is-search-box__kbd">/</kbd>
          )}
        </div>
      )}

      {/* 模式 A：单键反向按软件拆解 */}
      {keyBreakdown ? (
        <div className="is-app-list">
          {keyBreakdown.apps.length === 0 ? (
            <div className="is-empty-inline">{t('inputStats.noKeyInApps')}</div>
          ) : (
            keyBreakdown.apps.map((item) => {
              const pct =
                keyBreakdown.total > 0 ? Math.round((item.count / keyBreakdown.total) * 100) : 0;
              const isSelected = selectedAppId === item.appId;
              return (
                <button
                  key={item.appId}
                  type="button"
                  className="is-app-row is-app-row--reverse"
                  data-active={isSelected}
                  onClick={() => onSelectApp(isSelected ? null : item.appId)}
                >
                  <div className="is-app-row__top">
                    <AppIconBadge icon={item.icon} name={item.appName} highlight={isSelected} />
                    <span className="is-app-row__name">{item.appName}</span>
                    <span className="is-app-row__count cn-numeric">
                      {item.count.toLocaleString()}
                      <small>{pct}%</small>
                    </span>
                  </div>
                  <div className="is-hbar-track">
                    <div className="is-hbar-fill" data-rank="top" style={{ width: `${Math.max(4, pct)}%` }} />
                  </div>
                </button>
              );
            })
          )}
        </div>
      ) : (
        /* 模式 B：全部软件输入排行 + 内嵌 8 格 sparkline + 键帽徽章（图 3 左卡） */
        <div className="is-app-list">
          {filteredApps.length === 0 ? (
            <div className="is-empty-inline">
              {search ? t('inputStats.noSearchMatch') : t('inputStats.noAppsYet')}
            </div>
          ) : (
            filteredApps.map((app, index) => {
              const active = selectedAppId === app.appId;
              const sparkMax = Math.max(1, ...app.sparkline);
              const dur = formatActiveDuration(app.activeSecs);
              const dist = formatWristDistance(app.mouseMeters);
              return (
                <button
                  key={app.appId}
                  type="button"
                  className="is-app-row"
                  data-active={active}
                  data-top={index === 0 && !selectedAppId}
                  onClick={() => onSelectApp(active ? null : app.appId)}
                >
                  <AppIconBadge
                    icon={app.appIcon}
                    name={app.appName}
                    highlight={active || (index === 0 && !selectedAppId)}
                  />
                  <div className="is-app-row__info">
                    <span className="is-app-row__name">{app.appName}</span>
                    <span className="is-app-row__meta cn-numeric">
                      {app.keystrokes.toLocaleString()} {t('inputStats.unitKeysShort')} · {dist.value}
                      {dist.unit} · {dur.value}
                      {dur.unit}
                    </span>
                  </div>

                  {/* 内嵌 8 格迷你节奏 sparkline */}
                  <div className="is-sparkline" aria-hidden="true">
                    {app.sparkline.map((v, si) => {
                      const h = v <= 0 ? 14 : Math.max(22, Math.round((v / sparkMax) * 100));
                      const hot = v > 0 && v >= sparkMax * 0.7;
                      return (
                        <span
                          key={si}
                          className="is-sparkline__bar"
                          data-hot={hot && (active || index === 0)}
                          data-empty={v <= 0}
                          style={{ height: `${h}%` }}
                        />
                      );
                    })}
                  </div>

                  {/* 该软件内最常用的 2 枚物理键帽徽章 */}
                  <div className="is-app-row__caps">
                    {app.topKeys.slice(0, 2).map(([code, cnt]) => (
                      <kbd
                        key={code}
                        className="is-keychip"
                        title={`${keyDisplayName(code)}: ${cnt.toLocaleString()}`}
                      >
                        {keyShortBadge(code)}
                      </kbd>
                    ))}
                  </div>
                </button>
              );
            })
          )}
        </div>
      )}

      {/* 本周应用堆叠柱状图（呼应图 3 左下角 `This week`） */}
      <div className="is-weekly-stack">
        <div className="is-weekly-stack__head">
          <span className="is-weekly-stack__title">
            <Layers size={12} strokeWidth={1.8} />
            {t('inputStats.thisWeek')}
          </span>
          <span className="is-weekly-stack__total cn-numeric">
            <SoftSwapText value={weeklySum.toLocaleString()} /> {t('inputStats.unitKeysShort')}
          </span>
        </div>

        <div className="is-stack-bars">
          {WEEKDAYS.map((dayLbl, idx) => {
            const d = report.weeklyStack[idx];
            const total = d?.totalKeys ?? 0;
            const totalPct = total <= 0 ? 4 : Math.max(10, Math.round((total / weeklyMax) * 100));
            const t1 = d && total > 0 ? Math.round((d.top1Keys / total) * 100) : 0;
            const t2 = d && total > 0 ? Math.round((d.top2Keys / total) * 100) : 0;
            const other = Math.max(0, 100 - t1 - t2);
            const isPeak = total > 0 && total === weeklyMax;
            return (
              <button
                key={idx}
                type="button"
                className="is-stack-col"
                onClick={() => d && onJumpToDay?.(d.day)}
                title={d ? `${d.day}: ${total.toLocaleString()} ${t('inputStats.unitKeysShort')}` : dayLbl}
              >
                <div className="is-stack-col__track">
                  <div
                    className="is-stack-col__bar"
                    data-peak={isPeak}
                    style={{ height: `${totalPct}%` }}
                  >
                    {other > 0 && (
                      <span className="is-stack-seg is-stack-seg--other" style={{ flexGrow: other }} />
                    )}
                    {t2 > 0 && (
                      <span className="is-stack-seg is-stack-seg--top2" style={{ flexGrow: t2 }} />
                    )}
                    {t1 > 0 && (
                      <span
                        className="is-stack-seg is-stack-seg--top1"
                        data-peak={isPeak}
                        style={{ flexGrow: t1 }}
                      />
                    )}
                  </div>
                </div>
                <span className="is-stack-col__day" data-active={isPeak}>
                  {dayLbl}
                </span>
              </button>
            );
          })}
        </div>

        <div className="is-stack-legend">
          {report.weeklyStackLabels[0] && (
            <span className="is-stack-legend__item">
              <i className="is-stack-dot is-stack-dot--top1" />
              {report.weeklyStackLabels[0]}
            </span>
          )}
          {report.weeklyStackLabels[1] && (
            <span className="is-stack-legend__item">
              <i className="is-stack-dot is-stack-dot--top2" />
              {report.weeklyStackLabels[1]}
            </span>
          )}
          <span className="is-stack-legend__item">
            <i className="is-stack-dot is-stack-dot--other" />
            {t('inputStats.otherApps')}
          </span>
        </div>

        {/* 参考图 3 左下角实体键帽交互提示条 */}
        <div className="is-kbd-hint-bar" aria-hidden="true">
          <span className="is-kbd-hint-bar__group">
            <kbd className="is-keychip is-keychip--xs">↑</kbd>
            <kbd className="is-keychip is-keychip--xs">↓</kbd>
            <span>{t('inputStats.hintSwitchApp')}</span>
          </span>
          <span className="is-kbd-hint-bar__group">
            <kbd className="is-keychip is-keychip--xs">Esc</kbd>
            <span>{t('inputStats.hintResetFilter')}</span>
          </span>
        </div>
      </div>
    </section>
  );
});

function AppIconBadge({
  icon,
  name,
  highlight = false,
}: {
  icon: string | null;
  name: string;
  highlight?: boolean;
}) {
  if (icon) {
    return (
      <span className="is-app-icon" data-highlight={highlight}>
        <img src={assetUrl(icon)} alt="" loading="lazy" decoding="async" />
      </span>
    );
  }
  return (
    <span className="is-app-icon is-app-icon--mono" data-highlight={highlight}>
      {appMonogram(name)}
    </span>
  );
}

// ───────────────────────── 高频按键直方图 & 高频快捷键组合 ─────────────────────────

interface KeyHistogramCardProps {
  report: InputReport;
  selectedKeyCode: string | null;
  onSelectKey: (code: string | null) => void;
}

export const KeyHistogramCard = memo(function KeyHistogramCard({
  report,
  selectedKeyCode,
  onSelectKey,
}: KeyHistogramCardProps) {
  const { t } = useTranslation();
  const topKeys = report.keys.slice(0, 10);
  const maxCount = topKeys[0]?.count ?? 1;

  return (
    <section
      className="is-card is-hist-card is-stagger-card"
      style={{ '--is-card-i': 3 } as React.CSSProperties}
    >
      <header className="is-card__head">
        <span className="is-card__icon" aria-hidden="true">
          <BarChart3 size={15} strokeWidth={1.7} />
        </span>
        <div className="is-card__titles">
          <ZhHeading as="h2" className="is-card__title">{t('inputStats.topKeysTitle')}</ZhHeading>
          <p className="is-card__sub">{t('inputStats.topKeysSub')}</p>
        </div>
      </header>

      {topKeys.length === 0 ? (
        <div className="is-empty-inline">{t('inputStats.noKeysYet')}</div>
      ) : (
        <div className="is-hist-list">
          {topKeys.map((item, idx) => {
            const pct = Math.max(3, Math.round((item.count / Math.max(1, maxCount)) * 100));
            const share =
              report.totalKeystrokes > 0
                ? ((item.count / report.totalKeystrokes) * 100).toFixed(1)
                : '0.0';
            const active = selectedKeyCode === item.keyCode;
            return (
              <button
                key={item.keyCode}
                type="button"
                className="is-hist-row"
                data-active={active}
                onClick={() => onSelectKey(active ? null : item.keyCode)}
              >
                <span className="is-hist-row__rank cn-numeric">{idx + 1}</span>
                <kbd className="is-keychip is-keychip--wide">{keyDisplayName(item.keyCode)}</kbd>
                <div className="is-hbar-track is-hbar-track--tall">
                  <div
                    className="is-hbar-fill"
                    data-rank={idx < 3 ? 'top' : 'mid'}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <span className="is-hist-row__val cn-numeric">
                  {formatCompactCount(item.count)}
                  <small>{share}%</small>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
});

interface HotCombosCardProps {
  report: InputReport;
  hoveredCombo: string | null;
  onHoverCombo: (combo: string | null) => void;
}

export const HotCombosCard = memo(function HotCombosCard({
  report,
  hoveredCombo,
  onHoverCombo,
}: HotCombosCardProps) {
  const { t } = useTranslation();
  const combos = report.combos.slice(0, 9);
  const maxCount = combos[0]?.count ?? 1;

  return (
    <section
      className="is-card is-combos-card is-stagger-card"
      style={{ '--is-card-i': 4 } as React.CSSProperties}
    >
      <header className="is-card__head is-card__head--between">
        <div className="is-card__head-left">
          <span className="is-card__icon" aria-hidden="true">
            <Command size={15} strokeWidth={1.7} />
          </span>
          <div className="is-card__titles">
            <ZhHeading as="h2" className="is-card__title">{t('inputStats.combosTitle')}</ZhHeading>
            <p className="is-card__sub">{t('inputStats.combosSub')}</p>
          </div>
        </div>
        <span className="is-pill-badge cn-numeric">
          {`${report.comboTotal.toLocaleString()}\u00A0${t('inputStats.unitTimes')}`}
        </span>
      </header>

      {combos.length === 0 ? (
        <div className="is-empty-inline">{t('inputStats.noCombosYet')}</div>
      ) : (
        <div className="is-combo-list" onMouseLeave={() => onHoverCombo(null)}>
          {combos.map((c, idx) => {
            const parts = c.combo.split('+');
            const pct = Math.max(5, Math.round((c.count / Math.max(1, maxCount)) * 100));
            const isHovered = hoveredCombo === c.combo;
            return (
              <div
                key={c.combo}
                className="is-combo-row"
                data-top={idx === 0}
                data-hovered={isHovered}
                onMouseEnter={() => onHoverCombo(c.combo)}
              >
                <div className="is-combo-row__keys">
                  {parts.map((p, pi) => (
                    <span key={`${p}-${pi}`} className="is-combo-row__part">
                      <kbd className="is-keychip">{p}</kbd>
                      {pi < parts.length - 1 && <span className="is-combo-row__plus">+</span>}
                    </span>
                  ))}
                </div>
                <div className="is-combo-row__right">
                  {c.topAppName && <span className="is-combo-row__app">{c.topAppName}</span>}
                  <div className="is-combo-row__meter">
                    <span className="is-combo-row__bar" style={{ width: `${pct}%` }} />
                  </div>
                  <span className="is-combo-row__cnt cn-numeric">{c.count.toLocaleString()}</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
});
