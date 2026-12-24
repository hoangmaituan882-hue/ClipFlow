// 灵动岛天气面板 —— 瑞士博朗 × Apple Widget 三档自适应双板设计（1:1 复刻三张参考图）：
// 通过 CSS Container Queries（`container-type: size`）配合自由拖拽缩放 / 一键三档切换，同一组件无缝形变：
// 1. 横向紧凑态（Compact，~456×198，图 1）：左彩色实况大字卡（晴日博朗黄 / 多云雾蓝 / 夜间深靛）+ 右深炭灰 5 日简表；
// 2. 中型方正态（Medium，~428×346，图 2）：上彩色实况卡（大温+大图标+城市与 H/L/风向 + 6 格逐时条）+ 下深炭灰 4 日含风力预报；
// 3. 纵向大卡态（Tall，~392×432，图 3）：上编辑感大温左/大图标右 + 城市与 H/L/风向 + 逐时条 + 下深炭灰 6 日+ 完整预报列表。

import './styles/panel-weather-core.css';
import './styles/panel-weather-detail.css';
import './styles/panel-weather-board.css';

import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import {
  AlertTriangle,
  Check,
  Info,
  Loader2,
  MapPin,
  Maximize2,
  Minimize2,
  Navigation,
  RefreshCw,
  Search,
  Sunrise,
  Sunset,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { island } from '@/lib/ipc/workspace';
import type { WeatherCity, WeatherPlace, WeatherSnapshot, WeatherUnit } from '@/lib/types';

import { WeatherGlyph } from './WeatherGlyph';
import {
  aqiMeta,
  buildWeatherSummary,
  cityDateKey,
  cityWallDate,
  computeRainOutlook,
  findNowHourIndex,
  findTodayIndex,
  formatDayLabel,
  formatDayLabelLong,
  formatTemp,
  formatTempFigure,
  formatUpdatedClock,
  formatWindSummary,
  isHourDaytime,
  isWeatherOutdated,
  kmhToBeaufort,
  pickHourlyStrip,
  warningColor,
  weatherConditionLabel,
  weatherHeroTheme,
  windDirectionArrow,
} from './weatherUtils';

export type WeatherCardSize = 'compact' | 'medium' | 'tall';

const WEATHER_MORPH_SPRING = {
  type: 'spring' as const,
  stiffness: 400,
  damping: 32,
};

export function IslandWeatherPanel({
  snap,
  loading,
  error,
  unit,
  cities,
  selectedIdx,
  cardSize,
  resizing = false,
  now,
  lang,
  onCycleSize,
  onRefresh,
  onSelectCity,
  onAddCity,
  onRemoveCity,
  onInputFocusChange,
  onInteractingChange,
}: {
  snap: WeatherSnapshot | null;
  loading: boolean;
  error: string | null;
  unit: WeatherUnit;
  cities: WeatherCity[];
  selectedIdx: number;
  cardSize: WeatherCardSize;
  resizing?: boolean;
  now: number;
  lang: string;
  onCycleSize: () => void;
  onRefresh: () => void;
  onSelectCity: (idx: number) => void;
  onAddCity: (city: WeatherCity) => void;
  onRemoveCity: (idx: number) => void;
  onInputFocusChange?: (focused: boolean) => void;
  onInteractingChange?: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  const reduce = useReducedMotion() ?? false;
  const morphOn = !reduce && !resizing;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<WeatherPlace[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchErr, setSearchErr] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const hourlyRef = useRef<HTMLDivElement | null>(null);

  const closeOverlays = useCallback(() => {
    setPickerOpen(false);
    setDetailsOpen(false);
    setSearchQuery('');
    setSearchHits([]);
    setSearchErr(null);
    onInputFocusChange?.(false);
    onInteractingChange?.(false);
  }, [onInputFocusChange, onInteractingChange]);

  useEffect(() => {
    if (!pickerOpen && !detailsOpen) return;
    onInteractingChange?.(true);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        closeOverlays();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [pickerOpen, detailsOpen, closeOverlays, onInteractingChange]);

  useEffect(
    () => () => {
      onInputFocusChange?.(false);
      onInteractingChange?.(false);
    },
    [onInputFocusChange, onInteractingChange],
  );

  // 城市搜索防抖
  useEffect(() => {
    if (!pickerOpen) return;
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits([]);
      setSearching(false);
      setSearchErr(null);
      return;
    }
    let cancelled = false;
    setSearching(true);
    setSearchErr(null);
    const timer = window.setTimeout(() => {
      void island
        .weatherSearchCity(q)
        .then((hits) => {
          if (cancelled) return;
          setSearchHits(hits);
          setSearching(false);
        })
        .catch((err) => {
          if (cancelled) return;
          setSearchHits([]);
          setSearchErr(err instanceof Error ? err.message : t('island.weatherSearchErr'));
          setSearching(false);
        });
    }, 260);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [pickerOpen, searchQuery, t]);

  const offsetSecs = snap?.utcOffsetSecs ?? -new Date().getTimezoneOffset() * 60;
  const todayIdx = useMemo(() => (snap ? findTodayIndex(snap.days, now, offsetSecs) : -1), [snap, now, offsetSecs]);
  const todayDay = todayIdx >= 0 && snap ? snap.days[todayIdx] : null;
  const nowHourIdx = useMemo(() => (snap ? findNowHourIndex(snap.hours, now, offsetSecs) : -1), [snap, now, offsetSecs]);

  const hourlyStrip = useMemo(
    () => (snap ? pickHourlyStrip(snap.hours, nowHourIdx, 2, 12) : []),
    [snap, nowHourIdx],
  );

  const futureDays = useMemo(() => {
    if (!snap || snap.days.length === 0) return [];
    const start = Math.max(0, todayIdx);
    return snap.days.slice(start, start + 10);
  }, [snap, todayIdx]);

  const rainOutlook = useMemo(() => (snap ? computeRainOutlook(snap, now) : null), [snap, now]);
  const summaryText = useMemo(
    () => (snap ? buildWeatherSummary(snap, unit, lang, now) : ''),
    [snap, unit, lang, now],
  );

  const todayDateStr = cityDateKey(now, offsetSecs);
  const tomorrowDateStr = cityDateKey(now + 86_400_000, offsetSecs);

  const handleHourlyWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = hourlyRef.current;
    if (!el) return;
    const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(d) > 0.5 && el.scrollWidth > el.clientWidth + 2) {
      el.scrollLeft += d;
      e.stopPropagation();
    }
  };

  /* ── 城市切换与实时搜索弹层 ── */
  const renderCityPicker = () => (
    <motion.div
      className="isl-wb__overlay isl-wb__picker"
      initial={{ opacity: 0, scale: 0.95, y: -4 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96, y: -3 }}
      transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="isl-w__picker-bar">
        <Search size={12} className="isl-w__picker-ico" />
        <input
          ref={searchInputRef}
          type="text"
          value={searchQuery}
          placeholder={t('island.weatherSearchPlaceholder')}
          className="isl-w__picker-input"
          onFocus={() => onInputFocusChange?.(true)}
          onBlur={() => onInputFocusChange?.(false)}
          onChange={(e) => setSearchQuery(e.target.value)}
        />
        {searching && <Loader2 size={12} className="isl-spin" />}
        <button
          type="button"
          className="isl-w__picker-close"
          aria-label={t('island.close')}
          onClick={closeOverlays}
        >
          <X size={12} />
        </button>
      </div>

      <div className="isl-w__picker-list">
        {searchQuery.trim().length > 0 ? (
          searchErr ? (
            <div className="isl-w__picker-hint">{searchErr}</div>
          ) : !searching && searchHits.length === 0 ? (
            <div className="isl-w__picker-hint">{t('island.weatherSearchEmpty')}</div>
          ) : (
            searchHits.map((p, idx) => (
              <button
                key={`${p.name}-${p.subtitle}-${idx}`}
                type="button"
                className="isl-w__picker-item"
                onClick={() => {
                  onAddCity(p.city);
                  closeOverlays();
                }}
              >
                <MapPin size={12} className="isl-w__picker-pin" />
                <span className="isl-w__picker-txt">
                  <strong>{p.name}</strong>
                  {p.subtitle && <em>{p.subtitle}</em>}
                </span>
              </button>
            ))
          )
        ) : (
          <>
            <button
              type="button"
              className={`isl-w__picker-item${selectedIdx < 0 ? ' is-selected' : ''}`}
              onClick={() => {
                onSelectCity(-1);
                closeOverlays();
              }}
            >
              <Navigation size={11} className="isl-w__picker-pin" />
              <span className="isl-w__picker-txt">
                <strong>{t('island.weatherAutoCity')}</strong>
                {snap?.isAuto && snap.displayName && <em>{snap.displayName}</em>}
              </span>
              {selectedIdx < 0 && <Check size={12} className="isl-w__picker-chk" />}
            </button>
            {cities.map((c, idx) => {
              const parts = c.name.split('·').map((s) => s.trim()).filter(Boolean);
              const main = parts[0] || c.name;
              const sub = parts.slice(1, 3).join(' · ');
              const active = selectedIdx === idx;
              return (
                <div key={`${c.name}-${idx}`} className={`isl-w__picker-row${active ? ' is-selected' : ''}`}>
                  <button
                    type="button"
                    className="isl-w__picker-item"
                    onClick={() => {
                      onSelectCity(idx);
                      closeOverlays();
                    }}
                  >
                    <MapPin size={11} className="isl-w__picker-pin" />
                    <span className="isl-w__picker-txt">
                      <strong>{main}</strong>
                      {sub && <em>{sub}</em>}
                    </span>
                    {active && <Check size={12} className="isl-w__picker-chk" />}
                  </button>
                  <button
                    type="button"
                    className="isl-w__picker-del"
                    aria-label={t('island.weatherRemoveCity')}
                    onClick={() => onRemoveCity(idx)}
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              );
            })}
          </>
        )}
      </div>
    </motion.div>
  );

  /* ── 详情浮层（按需点击 ⓘ 或预警徽章展开，保持主面纯正瑞士极简） ── */
  const renderDetailsDrawer = () => {
    if (!snap) return null;
    const aqi = snap.air;
    const aqiInfo = aqi ? aqiMeta(aqi.level, lang) : null;
    const outdated = isWeatherOutdated(snap, now);
    const maxRain = rainOutlook ? Math.max(0.15, ...rainOutlook.bars) : 1;

    let sunProgress: number | null = null;
    const riseStr = todayDay?.sunrise?.slice(11, 16) ?? null;
    const setStr = todayDay?.sunset?.slice(11, 16) ?? null;
    if (riseStr && setStr) {
      const toMin = (hm: string) => {
        const [h, m] = hm.split(':').map(Number);
        return (h || 0) * 60 + (m || 0);
      };
      const rMin = toMin(riseStr);
      const sMin = toMin(setStr);
      const wall = cityWallDate(now, offsetSecs);
      const curMin = wall.getUTCHours() * 60 + wall.getUTCMinutes();
      if (sMin > rMin) sunProgress = Math.max(0, Math.min(1, (curMin - rMin) / (sMin - rMin)));
    }

    return (
      <motion.div
        className="isl-wb__overlay isl-wb__drawer"
        initial={{ opacity: 0, scale: 0.96, y: 4 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.97, y: 4 }}
        transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="isl-wb__drawer-hdr">
          <span className="isl-wb__drawer-title">
            <strong>{snap.displayName || t('island.weatherAutoCity')}</strong>
            <em>{weatherConditionLabel(snap.weatherCode, lang)}</em>
          </span>
          <div className="isl-wb__drawer-acts">
            <button
              type="button"
              className="isl-w__picker-close"
              aria-label={t('island.weatherRefresh')}
              disabled={loading}
              onClick={onRefresh}
            >
              <RefreshCw size={11} className={loading ? 'isl-spin' : undefined} />
            </button>
            <button
              type="button"
              className="isl-w__picker-close"
              aria-label={t('island.close')}
              onClick={closeOverlays}
            >
              <X size={12} />
            </button>
          </div>
        </div>

        <div className="isl-wb__drawer-body">
          {snap.warnings.length > 0 && (
            <div
              className="isl-w__warn-box"
              style={{ borderColor: `color-mix(in srgb, ${warningColor(snap.warnings[0]!.level)} 45%, transparent)` }}
            >
              <div className="isl-w__warn-head">
                <AlertTriangle size={12} style={{ color: warningColor(snap.warnings[0]!.level), flexShrink: 0 }} />
                <strong>{snap.warnings[0]!.title}</strong>
              </div>
              {(snap.warnings[0]!.instruction || snap.warnings[0]!.text) && (
                <p className="isl-w__warn-body">{snap.warnings[0]!.instruction || snap.warnings[0]!.text}</p>
              )}
            </div>
          )}

          {summaryText && <p className="isl-wb__drawer-sum">{summaryText}</p>}

          {rainOutlook?.any && (
            <div className="isl-w__minutely" aria-label={t('island.weatherRain2h')}>
              <div className="isl-w__min-bars">
                {rainOutlook.bars.map((val, idx) => {
                  const pct =
                    val <= 0.005 ? 6 : Math.max(22, Math.min(100, (Math.sqrt(val) / Math.sqrt(maxRain)) * 100));
                  return <i key={idx} className={val > 0.005 ? 'is-wet' : 'is-dry'} style={{ height: `${Math.round(pct)}%` }} />;
                })}
              </div>
              <div className="isl-w__min-axis cn-numeric">
                <span>{t('island.weatherNow')}</span>
                <span>1h</span>
                <span>2h</span>
              </div>
            </div>
          )}

          <div className="isl-w__det-grid">
            <div className="isl-w__det-card">
              <span className="isl-w__det-k">{t('island.weatherFeels')}</span>
              <strong className="isl-w__det-v cn-numeric">{formatTemp(snap.feelsLike, unit)}</strong>
            </div>
            <div className="isl-w__det-card">
              <span className="isl-w__det-k">{t('island.weatherHumidity')}</span>
              <strong className="isl-w__det-v cn-numeric">{snap.humidity !== null ? `${snap.humidity}%` : '--'}</strong>
            </div>
            <div className="isl-w__det-card">
              <span className="isl-w__det-k">{t('island.weatherWind')}</span>
              <strong className="isl-w__det-v cn-numeric">{formatWindSummary(snap, lang)}</strong>
            </div>
            <div className="isl-w__det-card">
              <span className="isl-w__det-k">{t('island.weatherVisibility')}</span>
              <strong className="isl-w__det-v cn-numeric">
                {snap.visibilityKm !== null ? `${snap.visibilityKm.toFixed(snap.visibilityKm < 10 ? 1 : 0)} km` : '--'}
              </strong>
            </div>
            <div className="isl-w__det-card">
              <span className="isl-w__det-k">{t('island.weatherPressure')}</span>
              <strong className="isl-w__det-v cn-numeric">
                {snap.pressureHpa !== null ? `${Math.round(snap.pressureHpa)} hPa` : '--'}
              </strong>
            </div>
            <div className="isl-w__det-card">
              <span className="isl-w__det-k">{t('island.weatherUv')}</span>
              <strong className="isl-w__det-v cn-numeric">
                {snap.uv !== null
                  ? Math.round(snap.uv)
                  : todayDay?.uvMax !== null && todayDay?.uvMax !== undefined
                    ? Math.round(todayDay.uvMax)
                    : '--'}
              </strong>
            </div>
          </div>

          {(riseStr || setStr || aqi) && (
            <div className="isl-w__det-wide-row">
              {(riseStr || setStr) && (
                <div className="isl-w__det-sun">
                  <div className="isl-w__sun-times cn-numeric">
                    <span>
                      <Sunrise size={11} />
                      {riseStr ?? '--'}
                    </span>
                    <span>
                      <Sunset size={11} />
                      {setStr ?? '--'}
                    </span>
                  </div>
                  {sunProgress !== null && (
                    <div className="isl-w__sun-track" aria-hidden="true">
                      <i className="isl-w__sun-fill" style={{ width: `${Math.round(sunProgress * 100)}%` }} />
                      <b className="isl-w__sun-dot" style={{ left: `${Math.round(sunProgress * 100)}%` }} />
                    </div>
                  )}
                </div>
              )}
              {aqi && aqiInfo && (
                <div className="isl-w__det-aqi">
                  <span className="isl-w__det-aqi-top">
                    <i style={{ background: aqiInfo.color }} />
                    <strong className="cn-numeric">{aqi.aqi ?? '--'}</strong>
                    <em>{aqiInfo.label}</em>
                  </span>
                  <span className="isl-w__det-aqi-sub cn-numeric">
                    {aqi.pm25 !== null ? `PM2.5 ${aqi.pm25}` : ''}
                    {aqi.pm25 !== null && aqi.pm10 !== null ? ' · ' : ''}
                    {aqi.pm10 !== null ? `PM10 ${aqi.pm10}` : ''}
                  </span>
                </div>
              )}
            </div>
          )}

          <div className="isl-wb__drawer-foot cn-numeric">
            {outdated ? `${t('island.weatherCached')} · ` : ''}
            {t('island.weatherUpdatedAt', { time: formatUpdatedClock(snap.fetchedAtMs) })} · {snap.sourceName}
          </div>
        </div>
      </motion.div>
    );
  };

  /* ── 首帧加载 / 离线无缓存兜底 ── */
  if (!snap) {
    return (
      <div className="isl-wboard is-empty" onClick={(e) => e.stopPropagation()}>
        <AnimatePresence>{pickerOpen && renderCityPicker()}</AnimatePresence>
        {loading ? (
          <div className="isl-w__skeleton">
            <Loader2 size={18} className="isl-spin" />
            <span>{t('island.weatherLoading')}</span>
          </div>
        ) : (
          <div className="isl-w__err-state">
            <WeatherGlyph code={2} isDay size={28} dimmed />
            <p>{error || t('island.weatherUnavailable')}</p>
            <div className="isl-w__err-acts">
              <button type="button" className="isl-w__pill-btn is-primary" onClick={onRefresh}>
                <RefreshCw size={11} />
                {t('island.weatherRetry')}
              </button>
              <button
                type="button"
                className="isl-w__pill-btn"
                onClick={() => {
                  setPickerOpen(true);
                  window.setTimeout(() => searchInputRef.current?.focus(), 40);
                }}
              >
                <Search size={11} />
                {t('island.weatherChooseCity')}
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  const theme = weatherHeroTheme(snap.weatherCode, snap.isDay);
  const outdated = isWeatherOutdated(snap, now);
  const tempFig = formatTempFigure(snap.temperature, unit);
  const condText = weatherConditionLabel(snap.weatherCode, lang);
  const hiFig = todayDay ? formatTempFigure(todayDay.highC, unit) : '--';
  const loFig = todayDay ? formatTempFigure(todayDay.lowC, unit) : '--';
  const curWindScale = snap.windScale ?? (snap.windKmh !== null ? kmhToBeaufort(snap.windKmh) : null);
  const curWindArrow = windDirectionArrow(snap.windDirDeg);
  const cityTitle = snap.displayName || t('island.weatherAutoCity');
  const isZhOrJa = lang.toLowerCase().startsWith('zh') || lang.toLowerCase().startsWith('ja');
  const highLabel = isZhOrJa ? `高 ${hiFig}°` : `H: ${hiFig}°`;
  const lowLabel = isZhOrJa ? `低 ${loFig}°` : `L: ${loFig}°`;

  return (
    <div className="isl-wboard" onClick={(e) => e.stopPropagation()}>
      <AnimatePresence>
        {pickerOpen && renderCityPicker()}
        {detailsOpen && renderDetailsDrawer()}
      </AnimatePresence>

      <div className="isl-wb__shell">
        {/* 板块 A：语义色块实况主卡（晴日博朗黄 / 多云雾蓝 / 夜间深靛蓝） */}
        <motion.section
          layout={morphOn}
          transition={WEATHER_MORPH_SPRING}
          className={`isl-wb__hero${outdated ? ' is-stale' : ''}${theme.dark ? ' is-dark' : ''}`}
          style={
            {
              '--w-bg': theme.bg,
              '--w-ink': theme.ink,
              '--w-muted': theme.mutedInk,
              '--w-subtle': theme.subtleBg,
            } as React.CSSProperties
          }
        >
          {/* 右上角极轻操作组（悬停 / 聚焦浮现，不破坏纯正瑞士平面构成） */}
          <div className="isl-wb__tools">
            {snap.warnings.length > 0 && (
              <button
                type="button"
                className="isl-wb__tool is-warn"
                aria-label={snap.warnings[0]!.title}
                onClick={() => {
                  setPickerOpen(false);
                  setDetailsOpen((v) => !v);
                }}
              >
                <AlertTriangle size={11} strokeWidth={2.3} />
              </button>
            )}
            <button
              type="button"
              className="isl-wb__tool"
              aria-label={t('island.weatherTabDetails')}
              onClick={() => {
                setPickerOpen(false);
                setDetailsOpen((v) => !v);
              }}
            >
              <Info size={11} strokeWidth={2.2} />
            </button>
            <button
              type="button"
              className="isl-wb__tool"
              aria-label={t('island.weatherRefresh')}
              disabled={loading}
              onClick={onRefresh}
            >
              <RefreshCw size={10.5} strokeWidth={2.2} className={loading ? 'isl-spin' : undefined} />
            </button>
            <button
              type="button"
              className="isl-wb__tool"
              aria-label={t('island.weatherCycleSize')}
              onClick={onCycleSize}
            >
              {cardSize === 'tall' ? <Minimize2 size={10.5} strokeWidth={2.2} /> : <Maximize2 size={10.5} strokeWidth={2.2} />}
            </button>
          </div>

          {/* 顶部实况排布（CSS Container Query 自动切换 图1 横卡 / 图2 中型 / 图3 高卡，配合 layout 位移形变） */}
          <div className="isl-wb__hero-head">
            {/* 图 1 横向态顶行：图标 + 天气词 */}
            <motion.div
              layout={morphOn ? 'position' : false}
              transition={WEATHER_MORPH_SPRING}
              className="isl-wb__cond-row"
            >
              <WeatherGlyph code={snap.weatherCode} isDay={snap.isDay} size={20} variant="mono" />
              <span>{condText}</span>
            </motion.div>

            {/* 巨型温度数字 */}
            <motion.div
              layout={morphOn ? 'position' : false}
              transition={WEATHER_MORPH_SPRING}
              className="isl-wb__temp cn-numeric"
            >
              <span>{tempFig}</span>
              {tempFig !== '--' && <span className="isl-wb__deg">°</span>}
            </motion.div>

            {/* 图 2 / 图 3 主天气大剪影图标 */}
            <motion.div
              layout={morphOn ? 'position' : false}
              transition={WEATHER_MORPH_SPRING}
              className="isl-wb__big-ico"
              aria-hidden="true"
            >
              <WeatherGlyph code={snap.weatherCode} isDay={snap.isDay} size={42} variant="mono" />
            </motion.div>

            {/* 城市名（可点切换/搜索）+ H / L / 风向风级 */}
            <motion.div
              layout={morphOn ? 'position' : false}
              transition={WEATHER_MORPH_SPRING}
              className="isl-wb__place-block"
            >
              <button
                type="button"
                className="isl-wb__city-btn"
                onClick={() => {
                  setDetailsOpen(false);
                  setPickerOpen((v) => !v);
                }}
              >
                {snap.isAuto && <Navigation size={11} className="isl-wb__city-nav" />}
                <span>{cityTitle}</span>
              </button>
              <div className="isl-wb__hl cn-numeric">
                <span>{highLabel}</span>
                <span>{lowLabel}</span>
                {curWindScale !== null && (
                  <span className="isl-wb__wind-inline">
                    <i aria-hidden="true">{curWindArrow}</i>
                    {curWindScale}
                  </span>
                )}
              </div>
            </motion.div>
          </div>

          {/* 图 2 & 图 3 实况卡底部的 6 格逐时条（支持滚轮横滑浏览 24 小时） */}
          {hourlyStrip.length > 0 && (
            <div
              ref={hourlyRef}
              className="isl-wb__hourly"
              tabIndex={0}
              role="region"
              aria-label={t('island.weatherTabHourly')}
              onWheel={handleHourlyWheel}
            >
              {hourlyStrip.map((h, idx) => {
                const hh = h.time.slice(11, 13);
                const daytime = isHourDaytime(h.time, snap.days);
                return (
                  <div key={`${h.time}-${idx}`} className="isl-wb__hslot">
                    <span className="isl-wb__hhr cn-numeric">{hh}</span>
                    <span className="isl-wb__hico">
                      <WeatherGlyph code={h.code} isDay={daytime} size={20} variant="mono" />
                    </span>
                    <span className="isl-wb__htmp cn-numeric">{formatTempFigure(h.temperature, unit)}°</span>
                  </div>
                );
              })}
            </div>
          )}
        </motion.section>

        {/* 板块 B：深炭灰多日预报板（横态 5 行紧凑，中/高态完整星期 + 彩色图标 + 风向箭头与风力 + 灰低白高） */}
        <motion.section
          layout={morphOn}
          transition={WEATHER_MORPH_SPRING}
          className="isl-wb__forecast"
          aria-label={t('island.weatherTabDaily')}
        >
          <div className="isl-wb__days">
            {futureDays.map((d, idx) => {
              const isToday = d.date === todayDateStr || (idx === 0 && todayIdx < 0);
              const shortDay = formatDayLabel(d.date, todayDateStr, tomorrowDateStr, lang);
              const longDay = formatDayLabelLong(d.date, todayDateStr, tomorrowDateStr, lang);
              const dayWindScale = d.windMaxKmh !== null ? kmhToBeaufort(d.windMaxKmh) : null;
              const dayWindArrow = windDirectionArrow(d.windDirDeg ?? snap.windDirDeg);
              const lo = formatTempFigure(d.lowC, unit);
              const hi = formatTempFigure(d.highC, unit);
              return (
                <div key={d.date} className={`isl-wb__drow${isToday ? ' is-today' : ''}`}>
                  <span className="isl-wb__dname is-short">{shortDay}</span>
                  <span className="isl-wb__dname is-long">{longDay}</span>
                  <span className="isl-wb__dico">
                    <WeatherGlyph code={d.code} isDay size={18} variant="color" />
                  </span>
                  <span className="isl-wb__dwind cn-numeric">
                    {dayWindScale !== null ? (
                      <>
                        <i aria-hidden="true">{dayWindArrow}</i>
                        <span>{dayWindScale}</span>
                      </>
                    ) : (
                      ''
                    )}
                  </span>
                  <span className="isl-wb__dtemps cn-numeric">
                    <em className="isl-wb__dlo">
                      {lo}
                      <b className="isl-wb__deg-opt">°</b>
                    </em>
                    <strong className="isl-wb__dhi">
                      {hi}
                      <b className="isl-wb__deg-opt">°</b>
                    </strong>
                  </span>
                </div>
              );
            })}
          </div>
        </motion.section>
      </div>
    </div>
  );
}
