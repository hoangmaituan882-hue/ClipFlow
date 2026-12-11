// 二维点阵输入画像坐标板（精准复刻参考图 3 右卡 Tone 二维十字准星坐标网格）。
// X 轴：鼠标驱动（左）↔ 键盘驱动（右）；Y 轴：碎片轻点（下）↔ 高速深度流（上）。
// 自动绘制整体定位光晕圆点与 Top 6 应用坐标点，悬停应用圆点十字准星平滑滑移对焦。

import { Compass } from 'lucide-react';
import { memo, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { InputReport } from '@/lib/types';
import { ZhHeading } from '@/lib/typography';

import { SoftSwapText } from './SoftSwapText';
import { computeInputStylePoint, formatWristDistance } from './tklLayout';

interface InputStyleQuadrantCardProps {
  report: InputReport;
  selectedAppId: string | null;
  onSelectApp: (appId: string | null) => void;
}

export const InputStyleQuadrantCard = memo(function InputStyleQuadrantCard({
  report,
  selectedAppId,
  onSelectApp,
}: InputStyleQuadrantCardProps) {
  const { t } = useTranslation();
  const [hoveredAppId, setHoveredAppId] = useState<string | null>(null);

  const overall = useMemo(
    () =>
      computeInputStylePoint({
        keystrokes: report.totalKeystrokes,
        mouseMeters: report.totalMouseMeters,
        clicks: report.totalLeftClicks + report.totalRightClicks + report.totalMiddleClicks,
        activeSecs: report.totalActiveSecs,
      }),
    [report],
  );

  const appPoints = useMemo(() => {
    return report.apps.slice(0, 6).map((app) => ({
      app,
      point: computeInputStylePoint({
        keystrokes: app.keystrokes,
        mouseMeters: app.mouseMeters,
        clicks: app.leftClicks + app.rightClicks,
        activeSecs: app.activeSecs,
      }),
    }));
  }, [report.apps]);

  const focusedEntry = useMemo(() => {
    const id = hoveredAppId ?? selectedAppId;
    if (!id) return null;
    return appPoints.find((e) => e.app.appId === id) ?? null;
  }, [hoveredAppId, selectedAppId, appPoints]);

  const activePoint = focusedEntry ? focusedEntry.point : overall;
  const activeTitle = focusedEntry ? focusedEntry.app.appName : t('inputStats.overallPersona');
  const activeStyleLabel = useMemo(() => {
    const isKb = activePoint.x >= 55;
    const isFlow = activePoint.y >= 52;
    if (isKb && isFlow) return t('inputStats.personaCoder');
    if (isKb && !isFlow) return t('inputStats.personaWriter');
    if (!isKb && isFlow) return t('inputStats.personaDesigner');
    return t('inputStats.personaExplorer');
  }, [activePoint, t]);

  return (
    <section
      className="is-card is-quad-card is-stagger-card"
      style={{ '--is-card-i': 5 } as React.CSSProperties}
    >
      <header className="is-card__head is-card__head--between">
        <div className="is-card__head-left">
          <span className="is-card__icon" aria-hidden="true">
            <Compass size={15} strokeWidth={1.7} />
          </span>
          <div className="is-card__titles">
            <ZhHeading as="h2" className="is-card__title">{t('inputStats.personaTitle')}</ZhHeading>
            <p className="is-card__sub">
              <SoftSwapText value={`${activeTitle} · ${activeStyleLabel}`} />
            </p>
          </div>
        </div>
        <span className="is-pill-badge cn-numeric">
          <SoftSwapText value={`${activePoint.keyboardShare}%\u00A0⌨ · ${activePoint.kpm}\u00A0kpm`} />
        </span>
      </header>

      {/* 二维点阵画布（呼应图 3 右卡十字准星与脉冲蓝晕标点） */}
      <div
        className="is-quad-stage"
        onMouseLeave={() => setHoveredAppId(null)}
        role="img"
        aria-label={t('inputStats.personaTitle')}
      >
        <span className="is-quad-axis is-quad-axis--top">{t('inputStats.axisFlow')}</span>
        <span className="is-quad-axis is-quad-axis--bottom">{t('inputStats.axisBurst')}</span>
        <span className="is-quad-axis is-quad-axis--left">{t('inputStats.axisMouse')}</span>
        <span className="is-quad-axis is-quad-axis--right">{t('inputStats.axisKeyboard')}</span>

        {/* 动态十字虚线准星（随悬停或筛选应用丝滑平移） */}
        <span
          className="is-quad-cross is-quad-cross--v"
          style={{ left: `${activePoint.x}%` }}
          aria-hidden="true"
        />
        <span
          className="is-quad-cross is-quad-cross--h"
          style={{ bottom: `${activePoint.y}%` }}
          aria-hidden="true"
        />

        {/* Top 6 软件坐标小点（悬停对焦、点击过滤整页热力图） */}
        {appPoints.map(({ app, point }) => {
          const isFocused = focusedEntry?.app.appId === app.appId;
          const dist = formatWristDistance(app.mouseMeters);
          return (
            <button
              key={app.appId}
              type="button"
              className="is-quad-dot"
              data-focused={isFocused}
              style={{ left: `${point.x}%`, bottom: `${point.y}%` }}
              onMouseEnter={() => setHoveredAppId(app.appId)}
              onClick={() => onSelectApp(selectedAppId === app.appId ? null : app.appId)}
              title={`${app.appName}: ${point.keyboardShare}% ⌨ · ${dist.value}${dist.unit}`}
            >
              <span className="is-quad-dot__label">{app.appName}</span>
            </button>
          );
        })}

        {/* 主定位同心蓝晕标点（参考图 3 右卡中央发光蓝环 + 实心白芯） */}
        <span
          className="is-quad-reticle"
          style={{ left: `${activePoint.x}%`, bottom: `${activePoint.y}%` }}
          aria-hidden="true"
        >
          <i className="is-quad-reticle__halo" />
          <i className="is-quad-reticle__core" />
        </span>
      </div>

      {/* 底部快速切换芯片（呼应图 3 右卡底部 `Then [Shorter] [Add numbers]` 轻胶囊行） */}
      <div className="is-quad-chips">
        <button
          type="button"
          className="is-quad-chip"
          data-active={!selectedAppId && !hoveredAppId}
          onClick={() => onSelectApp(null)}
        >
          {t('inputStats.overallPersona')}
        </button>
        {appPoints.slice(0, 4).map(({ app }) => {
          const active = selectedAppId === app.appId;
          return (
            <button
              key={app.appId}
              type="button"
              className="is-quad-chip"
              data-active={active}
              onMouseEnter={() => setHoveredAppId(app.appId)}
              onMouseLeave={() => setHoveredAppId(null)}
              onClick={() => onSelectApp(active ? null : app.appId)}
            >
              {app.appName}
            </button>
          );
        })}
      </div>
    </section>
  );
});
