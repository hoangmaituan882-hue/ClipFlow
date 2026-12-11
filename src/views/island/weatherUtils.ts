// 灵动岛天气的纯数据计算、格式化、2 小时短临降水与自然语言摘要（无副作用，便于单测）。
// 摘要与降水条规则参考 MoFeng2223/BrimDeck（Apache-2.0）的 WeatherSummary。

import type { WeatherDayPoint, WeatherHourPoint, WeatherSnapshot, WeatherUnit } from '@/lib/types';

export type WeatherCategory =
  | 'clear'
  | 'partly-cloudy'
  | 'overcast'
  | 'fog'
  | 'haze'
  | 'dust'
  | 'drizzle'
  | 'rain'
  | 'heavy-rain'
  | 'sleet'
  | 'snow'
  | 'thunder';

export interface RainOutlook {
  bars: number[];
  startsIn: number | null;
  stopsIn: number | null;
  raining: boolean;
  any: boolean;
  snow: boolean;
  spanMinutes: number;
}

export function toDisplayTemp(celsius: number | null | undefined, unit: WeatherUnit): number | null {
  if (celsius === null || celsius === undefined || !Number.isFinite(celsius)) return null;
  return unit === 'f' ? (celsius * 9) / 5 + 32 : celsius;
}

export function formatTempFigure(celsius: number | null | undefined, unit: WeatherUnit): string {
  const v = toDisplayTemp(celsius, unit);
  if (v === null) return '--';
  const rounded = Math.round(v);
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

export function formatTempUnit(unit: WeatherUnit): string {
  return unit === 'f' ? '°F' : '°C';
}

export function formatTemp(celsius: number | null | undefined, unit: WeatherUnit): string {
  const fig = formatTempFigure(celsius, unit);
  return fig === '--' ? '--' : `${fig}${formatTempUnit(unit)}`;
}

export function formatTempRange(
  lowC: number | null | undefined,
  highC: number | null | undefined,
  unit: WeatherUnit,
): string {
  const lo = formatTempFigure(lowC, unit);
  const hi = formatTempFigure(highC, unit);
  if (lo === '--' && hi === '--') return '';
  return `${lo} ~ ${hi}${formatTempUnit(unit)}`;
}

/** 根据城市 UTC 偏移秒数计算城市当前挂钟日期时间（用 UTC 字段读取以避免本机时区干扰）。 */
export function cityWallDate(nowMs: number, utcOffsetSecs: number): Date {
  return new Date(nowMs + utcOffsetSecs * 1000);
}

export function cityDateKey(nowMs: number, utcOffsetSecs: number): string {
  const d = cityWallDate(nowMs, utcOffsetSecs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function cityHourKey(nowMs: number, utcOffsetSecs: number): string {
  const d = cityWallDate(nowMs, utcOffsetSecs);
  const h = String(d.getUTCHours()).padStart(2, '0');
  return `${cityDateKey(nowMs, utcOffsetSecs)}T${h}:00`;
}

/** 把 WMO 天气代码归类为视觉天气类别。 */
export function weatherCategory(code: number | null | undefined): WeatherCategory {
  if (code === null || code === undefined) return 'partly-cloudy';
  if (code === 0) return 'clear';
  if (code === 1 || code === 2) return 'partly-cloudy';
  if (code === 3) return 'overcast';
  if (code === 5) return 'haze';
  if (code === 7) return 'dust';
  if (code === 45 || code === 48) return 'fog';
  if (code >= 51 && code <= 57) return 'drizzle';
  if (code === 66 || code === 67 || code === 68 || code === 69) return 'sleet';
  if (code === 61 || code === 80) return 'rain';
  if (code === 63 || code === 65 || code === 81 || code === 82) return 'heavy-rain';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if (code >= 95) return 'thunder';
  return 'partly-cloudy';
}

export function isPrecipitationCode(code: number | null | undefined): boolean {
  const cat = weatherCategory(code);
  return cat === 'drizzle' || cat === 'rain' || cat === 'heavy-rain' || cat === 'sleet' || cat === 'snow' || cat === 'thunder';
}

export function isSnowCode(code: number | null | undefined): boolean {
  return weatherCategory(code) === 'snow';
}

/** WMO 天气代码 → 简洁本地化天气词（支持 zh / en / ja）。 */
export function weatherConditionLabel(code: number | null | undefined, lang: string): string {
  const l = lang.toLowerCase();
  const isJa = l.startsWith('ja');
  const isEn = l.startsWith('en');

  const pick = (zh: string, en: string, ja: string) => (isEn ? en : isJa ? ja : zh);
  if (code === null || code === undefined) return pick('多云', 'Cloudy', 'くもり');
  switch (code) {
    case 0:
      return pick('晴', 'Clear', '晴れ');
    case 1:
      return pick('晴间多云', 'Mostly Clear', 'おおむね晴れ');
    case 2:
      return pick('多云', 'Partly Cloudy', '晴れ時々くもり');
    case 3:
      return pick('阴', 'Overcast', 'くもり');
    case 5:
      return pick('霾', 'Haze', '煙霧');
    case 7:
      return pick('沙尘', 'Dust', '砂塵');
    case 45:
    case 48:
      return pick('雾', 'Fog', '霧');
    case 51:
    case 53:
    case 55:
      return pick('毛毛雨', 'Drizzle', '霧雨');
    case 56:
    case 57:
    case 66:
    case 67:
      return pick('冻雨', 'Freezing Rain', '着氷性の雨');
    case 61:
      return pick('小雨', 'Light Rain', '小雨');
    case 63:
      return pick('中雨', 'Rain', '雨');
    case 65:
      return pick('大雨', 'Heavy Rain', '大雨');
    case 68:
    case 69:
      return pick('雨夹雪', 'Sleet', 'みぞれ');
    case 71:
      return pick('小雪', 'Light Snow', '小雪');
    case 73:
      return pick('中雪', 'Snow', '雪');
    case 75:
    case 77:
      return pick('大雪', 'Heavy Snow', '大雪');
    case 80:
      return pick('阵雨', 'Showers', 'にわか雨');
    case 81:
    case 82:
      return pick('强阵雨', 'Heavy Showers', '激しいにわか雨');
    case 85:
    case 86:
      return pick('阵雪', 'Snow Showers', 'にわか雪');
    case 95:
      return pick('雷阵雨', 'Thunderstorm', '雷雨');
    case 96:
    case 99:
      return pick('雷阵雨伴冰雹', 'Thunderstorm & Hail', 'ひょうを伴う雷雨');
    default:
      return pick('多云', 'Cloudy', 'くもり');
  }
}

/** 风速 (km/h) → 蒲福风级（0..12）。 */
export function kmhToBeaufort(kmh: number): number {
  const thresholds = [1, 6, 12, 20, 29, 39, 50, 62, 75, 89, 103, 118];
  for (let i = 0; i < thresholds.length; i += 1) {
    if (kmh < thresholds[i]!) return i;
  }
  return 12;
}

/** 风向角度 → 8 方位简称。 */
export function formatWindDir(deg: number | null | undefined, dirText: string | null | undefined, lang: string): string {
  const isZh = lang.toLowerCase().startsWith('zh');
  if (isZh && dirText) {
    return dirText.replace(/风$/, '');
  }
  if (deg === null || deg === undefined || !Number.isFinite(deg)) return '';
  const idx = Math.round((((deg % 360) + 360) % 360) / 45) % 8;
  if (lang.toLowerCase().startsWith('en')) {
    return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][idx]!;
  }
  if (lang.toLowerCase().startsWith('ja')) {
    return ['北', '北東', '東', '南東', '南', '南西', '西', '北西'][idx]!;
  }
  return ['北', '东北', '东', '东南', '南', '西南', '西', '西北'][idx]!;
}

export function formatWindSummary(snap: WeatherSnapshot, lang: string): string {
  const dir = formatWindDir(snap.windDirDeg, snap.windDir, lang);
  const scale = snap.windScale ?? (snap.windKmh !== null ? kmhToBeaufort(snap.windKmh) : null);
  const l = lang.toLowerCase();
  if (l.startsWith('en')) {
    const spd = snap.windKmh !== null ? `${Math.round(snap.windKmh)} km/h` : '--';
    return dir ? `${dir} ${spd}` : spd;
  }
  if (l.startsWith('ja')) {
    const spd = snap.windKmh !== null ? `${(snap.windKmh / 3.6).toFixed(1)} m/s` : '--';
    return dir ? `${dir} ${spd}` : spd;
  }
  if (scale !== null) {
    return dir ? `${dir} ${scale}级` : `${scale}级`;
  }
  return snap.windKmh !== null ? `${Math.round(snap.windKmh)} km/h` : '--';
}

export function aqiMeta(level: number, lang: string): { label: string; color: string } {
  const l = lang.toLowerCase();
  const pick = (zh: string, en: string, ja: string) => (l.startsWith('en') ? en : l.startsWith('ja') ? ja : zh);
  switch (level) {
    case 1:
      return { label: pick('优', 'Good', '良'), color: '#30d158' };
    case 2:
      return { label: pick('良', 'Moderate', '並'), color: '#ffd60a' };
    case 3:
      return { label: pick('轻度', 'Sensitive', 'やや悪'), color: '#ff9f0a' };
    case 4:
      return { label: pick('中度', 'Unhealthy', '悪'), color: '#ff453a' };
    case 5:
      return { label: pick('重度', 'Very Poor', '非常に悪'), color: '#bf5af2' };
    default:
      return { label: pick('严重', 'Hazardous', '危険'), color: '#ff2d55' };
  }
}

export function warningColor(level: string): string {
  switch (level.toLowerCase()) {
    case 'red':
      return '#ff453a';
    case 'orange':
      return '#ff9f0a';
    case 'yellow':
      return '#ffd60a';
    default:
      return '#38bdf8';
  }
}

/** 结合分钟降水序列计算未来 2 小时降水柱（24 根 5 分钟柱），以及开始/停止倒计时。 */
export function computeRainOutlook(snap: WeatherSnapshot, nowMs: number): RainOutlook | null {
  if (!snap.minutes || snap.minutes.length === 0) return null;
  const parsed = snap.minutes
    .map((m) => ({
      atMs: Date.parse(m.time),
      span: Math.max(5, m.spanMinutes || 5),
      precip: Math.max(0, m.precip),
    }))
    .filter((m) => Number.isFinite(m.atMs))
    .sort((a, b) => a.atMs - b.atMs);
  if (parsed.length === 0) return null;

  const span = Math.min(15, Math.max(5, parsed[0]!.span));
  const count = Math.floor(120 / span);
  const bars: number[] = [];
  let coveredNow = false;
  for (let i = 0; i < count; i += 1) {
    const mid = nowMs + (i * span + span / 2) * 60_000;
    const hit = parsed.find((p) => mid >= p.atMs && mid < p.atMs + p.span * 60_000);
    if (hit) {
      if (i === 0) coveredNow = true;
      bars.push((hit.precip * span) / hit.span);
    } else {
      bars.push(0);
    }
  }
  if (!coveredNow) return null;

  const startIdx = bars.findIndex((b) => b > 0.005);
  const startsIn = startIdx < 0 ? null : startIdx * span;
  let stopsIn: number | null = null;
  if (startIdx >= 0) {
    const stopIdx = bars.findIndex((b, idx) => idx > startIdx && b <= 0.005);
    if (stopIdx > 0) stopsIn = stopIdx * span;
  }
  const snow = isSnowCode(snap.weatherCode);
  return {
    bars,
    startsIn,
    stopsIn,
    raining: startsIn === 0,
    any: startsIn !== null,
    snow,
    spanMinutes: span,
  };
}

/** 找到今天在 `snap.days` 中的索引（考虑小米/Open-Meteo 开头可能包含昨天）。 */
export function findTodayIndex(days: WeatherDayPoint[], nowMs: number, utcOffsetSecs: number): number {
  const key = cityDateKey(nowMs, utcOffsetSecs);
  const idx = days.findIndex((d) => d.date === key);
  return idx >= 0 ? idx : days.length > 0 ? 0 : -1;
}

/** 找到当前小时在 `snap.hours` 中的索引。 */
export function findNowHourIndex(hours: WeatherHourPoint[], nowMs: number, utcOffsetSecs: number): number {
  if (hours.length === 0) return -1;
  const key = cityHourKey(nowMs, utcOffsetSecs);
  const exact = hours.findIndex((h) => h.time === key);
  if (exact >= 0) return exact;
  const next = hours.findIndex((h) => h.time >= key);
  return next >= 0 ? next : 0;
}

/** 判断某个 `yyyy-MM-ddTHH:00` 整点是否处于白天（利用当天的日出日落，缺省按 06..18 点）。 */
export function isHourDaytime(hourTime: string, days: WeatherDayPoint[]): boolean {
  const datePart = hourTime.slice(0, 10);
  const day = days.find((d) => d.date === datePart);
  if (day?.sunrise && day?.sunset) {
    return hourTime >= day.sunrise && hourTime < day.sunset;
  }
  const h = Number.parseInt(hourTime.slice(11, 13), 10);
  return Number.isFinite(h) ? h >= 6 && h < 18 : true;
}

/** 生成 1 句自然语言天气摘要：优先 2h 短临降水，其次来源中文摘要，再其次未来 24h 降水/温差。 */
export function buildWeatherSummary(
  snap: WeatherSnapshot,
  unit: WeatherUnit,
  lang: string,
  nowMs: number,
): string {
  const l = lang.toLowerCase();
  const isZh = l.startsWith('zh');
  const isJa = l.startsWith('ja');
  const outlook = computeRainOutlook(snap, nowMs);

  // 1. 未来 2 小时有降水
  if (outlook?.any) {
    if (isZh && snap.minuteSummary) {
      return snap.minuteSummary.endsWith('。') ? snap.minuteSummary : `${snap.minuteSummary}。`;
    }
    const what = outlook.snow
      ? isZh
        ? '雪'
        : isJa
          ? '雪'
          : 'Snow'
      : isZh
        ? '雨'
        : isJa
          ? '雨'
          : 'Rain';
    if (outlook.raining) {
      if (outlook.stopsIn !== null) {
        return isZh
          ? `${what}将在约 ${outlook.stopsIn} 分钟后停。`
          : isJa
            ? `あと約${outlook.stopsIn}分で${what}がやむ見込み。`
            : `${what} stopping in about ${outlook.stopsIn} min.`;
      }
      return isZh
        ? `当前有${what}，未来 2 小时持续。`
        : isJa
          ? `${what}が今後2時間続く見込み。`
          : `${what} continuing for the next 2 hours.`;
    }
    if (outlook.startsIn !== null) {
      return isZh
        ? `约 ${outlook.startsIn} 分钟后开始下${what}。`
        : isJa
          ? `約${outlook.startsIn}分後に${what}が降り始めます。`
          : `${what} starting in about ${outlook.startsIn} min.`;
    }
  }

  // 2. 中文环境下小米逐小时附带的一句话摘要
  if (isZh && snap.summary) {
    return snap.summary.endsWith('。') ? snap.summary : `${snap.summary}。`;
  }

  // 3. 未来 24 小时降水检查 + 较昨日最高温差 ≥ 3°C
  const parts: string[] = [];
  const nowIdx = findNowHourIndex(snap.hours, nowMs, snap.utcOffsetSecs);
  const ahead = nowIdx >= 0 ? snap.hours.slice(nowIdx, nowIdx + 24) : snap.hours.slice(0, 24);
  const wet = ahead.find((h) => isPrecipitationCode(h.code) || (h.rainProb ?? 0) >= 60);
  if (wet) {
    const hr = wet.time.slice(11, 16);
    const snow = isSnowCode(wet.code);
    parts.push(
      isZh
        ? `${hr} 前后有${snow ? '降雪' : '降水'}`
        : isJa
          ? `${hr}頃に${snow ? '雪' : '雨'}の見込み`
          : `${snow ? 'Snow' : 'Rain'} likely around ${hr}`,
    );
  } else if (ahead.length > 0) {
    parts.push(
      isZh ? '24 小时内无明显降水' : isJa ? '今後24時間は降水なし' : 'No rain expected in the next 24h',
    );
  }

  const todayIdx = findTodayIndex(snap.days, nowMs, snap.utcOffsetSecs);
  if (todayIdx >= 1) {
    const todayHigh = snap.days[todayIdx]?.highC;
    const yestHigh = snap.days[todayIdx - 1]?.highC;
    if (todayHigh !== null && todayHigh !== undefined && yestHigh !== null && yestHigh !== undefined) {
      const diffC = Math.round(todayHigh) - Math.round(yestHigh);
      if (Math.abs(diffC) >= 3) {
        const shownDiff = Math.abs(unit === 'f' ? Math.round((diffC * 9) / 5) : diffC);
        const u = formatTempUnit(unit);
        parts.push(
          diffC > 0
            ? isZh
              ? `比昨天暖 ${shownDiff}${u}`
              : isJa
                ? `昨日より${shownDiff}${u}高め`
                : `${shownDiff}${u} warmer than yesterday`
            : isZh
              ? `比昨天凉 ${shownDiff}${u}`
              : isJa
                ? `昨日より${shownDiff}${u}低め`
                : `${shownDiff}${u} cooler than yesterday`,
        );
      }
    }
  }

  if (parts.length === 0) return '';
  return isZh ? `${parts.join('，')}。` : isJa ? `${parts.join('、')}。` : `${parts.join(', ')}.`;
}

/** 格式化更新时间（如 `14:05`）以及距今是否陈旧（> 60 分钟）。 */
export function formatUpdatedClock(fetchedAtMs: number): string {
  const d = new Date(fetchedAtMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function isWeatherOutdated(snap: WeatherSnapshot, nowMs: number): boolean {
  return snap.stale || nowMs - snap.fetchedAtMs > 60 * 60_000;
}

/** 格式化「周四 / Thu / 木」短日期标签（用于图 1 横向紧凑模式）。 */
export function formatDayLabel(dateStr: string, todayStr: string, tomorrowStr: string, lang: string): string {
  const l = lang.toLowerCase();
  if (dateStr === todayStr) return l.startsWith('en') ? 'Today' : l.startsWith('ja') ? '今日' : '今天';
  if (dateStr === tomorrowStr) return l.startsWith('en') ? 'Tmrw' : l.startsWith('ja') ? '明日' : '明天';
  const [y, m, d] = dateStr.split('-').map((n) => Number.parseInt(n, 10));
  if (!y || !m || !d) return dateStr.slice(5);
  const dt = new Date(y, m - 1, d);
  return new Intl.DateTimeFormat(lang, { weekday: 'short' }).format(dt);
}

/** 格式化「星期四 / Thursday / 木曜日」完整星期标签（用于图 2 / 图 3 中型与高型展开模式）。 */
export function formatDayLabelLong(dateStr: string, todayStr: string, tomorrowStr: string, lang: string): string {
  const l = lang.toLowerCase();
  if (dateStr === todayStr) return l.startsWith('en') ? 'Today' : l.startsWith('ja') ? '今日' : '今天';
  if (dateStr === tomorrowStr) return l.startsWith('en') ? 'Tomorrow' : l.startsWith('ja') ? '明日' : '明天';
  const [y, m, d] = dateStr.split('-').map((n) => Number.parseInt(n, 10));
  if (!y || !m || !d) return dateStr.slice(5);
  const dt = new Date(y, m - 1, d);
  return new Intl.DateTimeFormat(lang, { weekday: 'long' }).format(dt);
}

/** 风向角度（0..360）→ 瑞士极简 8 方位箭头（复刻参考图 `↗ 4`、`→ 4`、`↘ 3`）。 */
export function windDirectionArrow(deg: number | null | undefined): string {
  if (deg === null || deg === undefined || !Number.isFinite(deg)) return '↗';
  const idx = Math.round((((deg % 360) + 360) % 360) / 45) % 8;
  return ['↓', '↙', '←', '↖', '↑', '↗', '→', '↘'][idx]!;
}

export interface WeatherHeroTheme {
  bg: string;
  ink: string;
  mutedInk: string;
  subtleBg: string;
  dark: boolean;
}

/** 按天气现象与昼夜映射瑞士色块实况卡配色（图 1 晴日博朗黄 `#ffd400`，图 2/3 多云雾蓝 `#a9c3ce`，夜间深靛蓝护眼）。 */
export function weatherHeroTheme(code: number | null | undefined, isDay: boolean): WeatherHeroTheme {
  const cat = weatherCategory(code);
  if (cat === 'thunder') {
    return {
      bg: '#262d38',
      ink: '#f8fafc',
      mutedInk: 'rgba(248, 250, 252, 0.72)',
      subtleBg: 'rgba(255, 255, 255, 0.12)',
      dark: true,
    };
  }
  if (!isDay) {
    return {
      bg: '#233146',
      ink: '#f3f7fc',
      mutedInk: 'rgba(243, 247, 252, 0.72)',
      subtleBg: 'rgba(255, 255, 255, 0.12)',
      dark: true,
    };
  }
  if (cat === 'clear') {
    return {
      bg: '#ffd400',
      ink: '#0a0a0c',
      mutedInk: 'rgba(10, 10, 12, 0.68)',
      subtleBg: 'rgba(10, 10, 12, 0.08)',
      dark: false,
    };
  }
  if (cat === 'heavy-rain') {
    return {
      bg: '#34475a',
      ink: '#f5f8fc',
      mutedInk: 'rgba(245, 248, 252, 0.74)',
      subtleBg: 'rgba(255, 255, 255, 0.12)',
      dark: true,
    };
  }
  if (cat === 'drizzle' || cat === 'rain') {
    return {
      bg: '#95afc2',
      ink: '#0a0a0c',
      mutedInk: 'rgba(10, 10, 12, 0.68)',
      subtleBg: 'rgba(10, 10, 12, 0.08)',
      dark: false,
    };
  }
  if (cat === 'snow' || cat === 'sleet') {
    return {
      bg: '#d7e4ec',
      ink: '#0a0a0c',
      mutedInk: 'rgba(10, 10, 12, 0.66)',
      subtleBg: 'rgba(10, 10, 12, 0.08)',
      dark: false,
    };
  }
  if (cat === 'fog' || cat === 'haze' || cat === 'dust') {
    return {
      bg: '#d2cdc4',
      ink: '#0a0a0c',
      mutedInk: 'rgba(10, 10, 12, 0.66)',
      subtleBg: 'rgba(10, 10, 12, 0.08)',
      dark: false,
    };
  }
  // partly-cloudy / overcast (Images 2 & 3 signature sky slate)
  return {
    bg: '#a9c3ce',
    ink: '#0a0a0c',
    mutedInk: 'rgba(10, 10, 12, 0.68)',
    subtleBg: 'rgba(10, 10, 12, 0.08)',
    dark: false,
  };
}

/** 抽取用于实况卡底部的横向逐时条（默认每 2 小时取 1 格，复刻图 2/3 的 `12 14 16 18 20 22` 节奏）。 */
export function pickHourlyStrip(
  hours: WeatherHourPoint[],
  nowIdx: number,
  stepHours = 2,
  maxSlots = 12,
): WeatherHourPoint[] {
  if (hours.length === 0) return [];
  const start = Math.max(0, nowIdx);
  const ahead = hours.slice(start);
  if (ahead.length <= 6) return ahead;
  // 若数据源本身已超过 1 小时间隔（如每 2 小时一点），直接顺序取，不二次跳格
  let step = stepHours;
  if (ahead.length >= 2) {
    const h0 = Number.parseInt(ahead[0]!.time.slice(11, 13), 10);
    const h1 = Number.parseInt(ahead[1]!.time.slice(11, 13), 10);
    const diff = ((h1 - h0) % 24 + 24) % 24;
    if (diff >= stepHours) step = 1;
  }
  const out: WeatherHourPoint[] = [];
  for (let i = 0; i < ahead.length && out.length < maxSlots; i += step) {
    out.push(ahead[i]!);
  }
  return out;
}
