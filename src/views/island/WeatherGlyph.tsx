// 瑞士博朗 / Apple Widget 风格天气图标体系（严格对照参考图）：
// - `variant="mono"`（彩色实况卡内）：纯色高对比剪影（圆点光芒太阳、饱满纯黑/纯白云朵与叠加剪影），继承 `currentColor`；
// - `variant="color"`（深炭灰预报卡与收起态内）：明黄圆点太阳、晴空蓝云、冷灰雨云与柔和蓝灰阴云，视觉一眼区分。

import { weatherCategory } from './weatherUtils';

/** 8 颗环绕圆点光芒（1:1 复刻参考图中太阳周围那圈标志性圆点射线）。 */
const SUN_DOTS: [number, number][] = [
  [12, 3.1],
  [18.3, 5.7],
  [20.9, 12],
  [18.3, 18.3],
  [12, 20.9],
  [5.7, 18.3],
  [3.1, 12],
  [5.7, 5.7],
];

/** 左上角露出半颗小太阳的外围圆点（用于晴间多云图标，确保与云朵轮廓有清晰呼吸感，复刻图 2 / 图 3）。 */
const MINI_SUN_DOTS: [number, number][] = [
  [7.8, 2.2],
  [11.8, 3.6],
  [3.9, 3.8],
  [2.3, 7.6],
  [3.8, 11.4],
];

export function WeatherGlyph({
  code,
  isDay = true,
  size = 20,
  dimmed = false,
  variant = 'color',
}: {
  code: number | null | undefined;
  isDay?: boolean;
  size?: number;
  dimmed?: boolean;
  variant?: 'color' | 'mono';
}) {
  const cat = weatherCategory(code);
  const style = dimmed ? { opacity: 0.52 } : undefined;
  const isMono = variant === 'mono';

  if (cat === 'clear') {
    if (isDay) {
      const sunFill = isMono ? 'currentColor' : '#ffd400';
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={style}>
          <circle className="isl-liv-sun-core" cx="12" cy="12" r="5.1" fill={sunFill} />
          <g className="isl-liv-sun-rays">
            {SUN_DOTS.map(([cx, cy], idx) => (
              <circle key={idx} cx={cx} cy={cy} r="1.28" fill={sunFill} />
            ))}
          </g>
        </svg>
      );
    }
    const moonFill = isMono ? 'currentColor' : '#c7d8ff';
    const starFill = isMono ? 'currentColor' : '#ffd400';
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={style}>
        <path
          d="M19.3 14.7A7.5 7.5 0 0 1 9.3 4.7a7.5 7.5 0 1 0 10 10Z"
          fill={moonFill}
        />
        <circle className="isl-liv-star" cx="17.8" cy="6.1" r="1.25" fill={starFill} />
      </svg>
    );
  }

  if (cat === 'partly-cloudy') {
    const sunFill = isMono ? 'currentColor' : '#ffd400';
    const cloudFill = isMono ? 'currentColor' : '#50b2f9';
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={style}>
        {isDay ? (
          <g className="isl-liv-mini-sun">
            <circle cx="7.8" cy="7.6" r="3.1" fill={sunFill} />
            {MINI_SUN_DOTS.map(([cx, cy], idx) => (
              <circle key={idx} cx={cx} cy={cy} r="1.05" fill={sunFill} />
            ))}
          </g>
        ) : (
          <path d="M10.4 10.6a4 4 0 0 1-4.8-4.8 4.2 4.2 0 1 0 4.8 4.8Z" fill={isMono ? 'currentColor' : '#b8ceff'} />
        )}
        {/* 饱满圆润几何云朵（在单色模式下叠加极细底色描边让太阳剪影清晰分离） */}
        <path
          className="isl-liv-cloud"
          d="M8.4 20.2h10.1a4 4 0 0 0 .42-7.98A5.4 5.4 0 0 0 8.5 11.1a4.1 4.1 0 0 0-.1 9.1Z"
          fill={cloudFill}
          stroke={isMono ? 'var(--w-bg, transparent)' : 'none'}
          strokeWidth={isMono ? '1.3' : '0'}
          paintOrder="stroke fill"
        />
      </svg>
    );
  }

  if (cat === 'overcast') {
    const cloudFill = isMono ? 'currentColor' : '#a9c3ce';
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={style}>
        <path
          className="isl-liv-cloud"
          d="M6.4 18.8h11.3a4.3 4.3 0 0 0 .45-8.58 5.9 5.9 0 0 0-11.3-1.26A4.4 4.4 0 0 0 6.4 18.8Z"
          fill={cloudFill}
        />
      </svg>
    );
  }

  if (cat === 'fog' || cat === 'haze' || cat === 'dust') {
    const tint = isMono ? 'currentColor' : cat === 'dust' ? '#e5b869' : '#a9c3ce';
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={style}>
        <path
          className="isl-liv-cloud"
          d="M6.6 13.8h10.8a3.4 3.4 0 0 0 .32-6.78 4.8 4.8 0 0 0-9.15-.98A3.5 3.5 0 0 0 6.6 13.8Z"
          fill={tint}
          fillOpacity={isMono ? 0.92 : 0.85}
        />
        <g stroke={tint} strokeWidth="2" strokeLinecap="round" strokeOpacity={isMono ? 0.78 : 0.88}>
          <line className="isl-liv-mist-1" x1="4.5" y1="17" x2="19.5" y2="17" />
          <line className="isl-liv-mist-2" x1="6.8" y1="20.4" x2="17.2" y2="20.4" />
        </g>
      </svg>
    );
  }

  if (cat === 'drizzle' || cat === 'rain' || cat === 'heavy-rain') {
    const cloudFill = isMono ? 'currentColor' : '#737d85';
    const dropColor = isMono ? 'currentColor' : cat === 'heavy-rain' ? '#60a5fa' : '#94a3b8';
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={style}>
        <path
          className="isl-liv-cloud"
          d="M6.6 15.2h10.9a3.85 3.85 0 0 0 .35-7.68 5.3 5.3 0 0 0-10.1-1.14A3.9 3.9 0 0 0 6.6 15.2Z"
          fill={cloudFill}
        />
        <g stroke={dropColor} strokeWidth="1.8" strokeLinecap="round">
          <line className="isl-liv-drop-1" x1="9.2" y1="17.5" x2="8.1" y2="20.6" />
          <line className="isl-liv-drop-2" x1="13.2" y1="17.5" x2="12.1" y2="20.8" />
          {cat !== 'drizzle' && <line className="isl-liv-drop-3" x1="16.8" y1="17.5" x2="15.7" y2="20.4" />}
        </g>
      </svg>
    );
  }

  if (cat === 'sleet') {
    const cloudFill = isMono ? 'currentColor' : '#8596a3';
    const accent = isMono ? 'currentColor' : '#7dd3fc';
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={style}>
        <path
          className="isl-liv-cloud"
          d="M6.6 15h10.9a3.8 3.8 0 0 0 .35-7.58 5.2 5.2 0 0 0-10-1.12A3.85 3.85 0 0 0 6.6 15Z"
          fill={cloudFill}
        />
        <line className="isl-liv-drop-1" x1="9" y1="17.3" x2="8" y2="20.4" stroke={accent} strokeWidth="1.8" strokeLinecap="round" />
        <circle className="isl-liv-flake-2" cx="13.2" cy="19.1" r="1.45" fill={isMono ? 'currentColor' : '#e0f2fe'} />
        <line className="isl-liv-drop-3" x1="16.9" y1="17.3" x2="15.9" y2="20.4" stroke={accent} strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  }

  if (cat === 'snow') {
    const cloudFill = isMono ? 'currentColor' : '#cbd5e1';
    const flake = isMono ? 'currentColor' : '#e0f2fe';
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={style}>
        <path
          className="isl-liv-cloud"
          d="M6.6 15h10.9a3.8 3.8 0 0 0 .35-7.58 5.2 5.2 0 0 0-10-1.12A3.85 3.85 0 0 0 6.6 15Z"
          fill={cloudFill}
        />
        <circle className="isl-liv-flake-1" cx="8.4" cy="18.4" r="1.4" fill={flake} />
        <circle className="isl-liv-flake-2" cx="12.4" cy="20.1" r="1.4" fill={flake} />
        <circle className="isl-liv-flake-3" cx="16.4" cy="18.4" r="1.4" fill={flake} />
      </svg>
    );
  }

  // thunder
  const cloudFill = isMono ? 'currentColor' : '#64748b';
  const boltFill = isMono ? 'currentColor' : '#ffd400';
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={style}>
      <path
        className="isl-liv-cloud"
        d="M6.6 14.6h10.9a3.7 3.7 0 0 0 .35-7.38 5.1 5.1 0 0 0-9.8-1.1A3.75 3.75 0 0 0 6.6 14.6Z"
        fill={cloudFill}
      />
      <path className="isl-liv-bolt" d="M13 14.2 9.6 18.6h2.6l-1 3.6 4.4-5h-2.6l.9-3Z" fill={boltFill} />
    </svg>
  );
}
