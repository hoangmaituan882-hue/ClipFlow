// 零依赖高分确定性 Canvas 2D 报告 PNG 渲染器：
// - 长图：逻辑宽 480px × 2.5 倍 = 1200px 宽，适合手机端长图分享；
// - 卡片：逻辑 360×640 × 3 倍 = 1080×1920 标准竖屏分享卡；
// - 原生支持暖纸浅色 / 炭黑深色与「隐藏应用信息」隐私脱敏模式。

import { assetUrl } from '@/lib/platform';
import type { PeriodReportPayload } from '@/lib/types';

import {
  buildPeriodBars,
  formatDeltaPill,
  formatReportCount,
  formatReportDistance,
  formatReportDuration,
  formatReportDurationParts,
  maskedAppLabel,
  maskedFocusAppLabel,
  reportDataColor,
  reportKindLabel,
  shortMonthDay,
  weekdayShortLabel,
} from './reportFormat';

export type ReportTheme = 'light' | 'dark';

interface Palette {
  bg: string;
  surface: string;
  surface2: string;
  heroBg: string;
  heroBorder: string;
  border: string;
  borderStrong: string;
  text: string;
  text2: string;
  text3: string;
  accent: string;
  accentStrong: string;
  accentSoft: string;
}

function paletteOf(theme: ReportTheme): Palette {
  if (theme === 'dark') {
    return {
      bg: '#161514',
      surface: '#201F1D',
      surface2: '#292725',
      heroBg: '#2A1F18',
      heroBorder: '#432D20',
      border: '#33302D',
      borderStrong: '#4A4540',
      text: '#F2EFEB',
      text2: '#ADA7A0',
      text3: '#7A746E',
      accent: '#F27A3E',
      accentStrong: '#FF9B63',
      accentSoft: '#3A2519',
    };
  }
  return {
    bg: '#F7F5F2',
    surface: '#FFFFFF',
    surface2: '#F4F1ED',
    heroBg: '#FDEDE3',
    heroBorder: '#F7D7C2',
    border: '#E9E5E0',
    borderStrong: '#D9D3CC',
    text: '#1F1D1B',
    text2: '#6B6661',
    text3: '#9C968F',
    accent: '#F27A3E',
    accentStrong: '#C2541C',
    accentSoft: '#FDEDE3',
  };
}

const FONT_STACK = '"HarmonyOS Sans SC", "Microsoft YaHei UI", "PingFang SC", system-ui, sans-serif';

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function fillRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fill: string,
  stroke?: string,
) {
  roundRectPath(ctx, x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
}

function drawEllipsis(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
) {
  if (ctx.measureText(text).width <= maxWidth) {
    ctx.fillText(text, x, y);
    return;
  }
  let out = text;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  ctx.fillText(`${out}…`, x, y);
}

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines = 3): string[] {
  const chars = Array.from(text);
  const lines: string[] = [];
  let cur = '';
  for (const ch of chars) {
    if (ch === '\n') {
      lines.push(cur);
      cur = '';
      continue;
    }
    const next = cur + ch;
    if (ctx.measureText(next).width > maxWidth && cur.length > 0) {
      lines.push(cur);
      cur = ch;
      if (lines.length >= maxLines) break;
    } else {
      cur = next;
    }
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  return lines;
}

async function loadIcons(
  report: PeriodReportPayload,
  hideApps: boolean,
): Promise<Map<number, HTMLImageElement>> {
  const map = new Map<number, HTMLImageElement>();
  if (hideApps) return map;
  await Promise.all(
    report.ranking.map(
      (app) =>
        new Promise<void>((resolve) => {
          if (!app.iconRelPath) {
            resolve();
            return;
          }
          const src = assetUrl(app.iconRelPath);
          if (!src) {
            resolve();
            return;
          }
          const img = new Image();
          img.crossOrigin = 'anonymous';
          img.onload = () => {
            map.set(app.appId, img);
            resolve();
          };
          img.onerror = () => resolve();
          img.src = src;
        }),
    ),
  );
  return map;
}

function drawSectionHeader(
  ctx: CanvasRenderingContext2D,
  p: Palette,
  x: number,
  y: number,
  num: string,
  title: string,
): number {
  ctx.font = `700 12px ${FONT_STACK}`;
  ctx.fillStyle = p.accentStrong;
  ctx.fillText(num, x, y);
  const nw = ctx.measureText(num).width;
  ctx.fillStyle = p.borderStrong;
  ctx.fillRect(x + nw + 8, y - 4, 16, 1.5);
  ctx.font = `600 15px ${FONT_STACK}`;
  ctx.fillStyle = p.text;
  ctx.fillText(title, x + nw + 32, y);
  return y + 18;
}

function drawPill(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  text: string,
  bg: string,
  fg: string,
  border?: string,
): number {
  ctx.font = `600 11px ${FONT_STACK}`;
  const tw = ctx.measureText(text).width;
  const w = tw + 20;
  fillRoundRect(ctx, x, y, w, 24, 12, bg, border);
  ctx.fillStyle = fg;
  ctx.fillText(text, x + 10, y + 16);
  return w;
}

async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<number[]> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Canvas PNG export failed'))), 'image/png');
  });
  const buf = await blob.arrayBuffer();
  return Array.from(new Uint8Array(buf));
}

/** 导出 Echo 风格高清长图 PNG（逻辑宽 480px × 2.5 = 1200px）。 */
export async function renderLongReportPng(
  report: PeriodReportPayload,
  opts: { theme: ReportTheme; hideApps: boolean; isZh: boolean },
): Promise<number[]> {
  try {
    return await renderLongReportPngInner(report, opts, false);
  } catch {
    // 若个别图标资产触发 Canvas 跨域污点，自动回退为纯色首字母徽标再导出，保证永不失败
    return renderLongReportPngInner(report, opts, true);
  }
}

async function renderLongReportPngInner(
  report: PeriodReportPayload,
  opts: { theme: ReportTheme; hideApps: boolean; isZh: boolean },
  skipIcons: boolean,
): Promise<number[]> {
  const p = paletteOf(opts.theme);
  const { hideApps, isZh } = opts;
  const icons = await loadIcons(report, hideApps || skipIcons);

  const W = 480;
  const PAD = 24;
  const CW = W - PAD * 2;
  const SCALE = 2.5;
  const SEC_HEAD_H = 28; // y + 10 baseline + 18 return offset

  const deltaPill = formatDeltaPill(report.kind, report.deltaSecs, report.prevTotalSecs, isZh);
  const hasFunChip = report.totalSecs >= 60;
  // 预测量 Hero 胶囊总宽，超出一行时自动折成两行并撑高 Hero 卡片，杜绝右侧溢出
  let heroPillsWrapped = false;
  if (deltaPill && hasFunChip) {
    const probe = document.createElement('canvas').getContext('2d');
    if (probe) {
      probe.font = `600 11px ${FONT_STACK}`;
      const w1 = probe.measureText(deltaPill).width + 20;
      const w2 = probe.measureText(report.screenFunChip).width + 20;
      if (w1 + 8 + w2 > CW - 40) heroPillsWrapped = true;
    }
  }
  const heroH = heroPillsWrapped ? 216 : 186;

  // 精确逐段累加高度（与下方绘制 y 递进 1:1 对齐，确保页脚绝不裁切）
  const hasRanking = report.ranking.length > 0;
  const hasHighlights = Boolean(report.busiestDay || report.latestUse || report.longestFocus);
  const hasKeys = report.input.keys > 0 || report.input.topShortcuts.length > 0;
  const hasMouse = report.input.mouseMm > 0 || report.input.totalClicks > 0 || report.input.scrollTicks > 0;

  let estH = PAD; // top pad
  estH += heroH + 24; // Hero
  estH += SEC_HEAD_H + (76 * 2 + 10) + 24; // 01 概览 (3x2)
  estH += SEC_HEAD_H + 178 + 24; // 02 每一天 / 每个月
  estH += SEC_HEAD_H + 126 + 24; // 03 一天里的节奏
  if (hasRanking) estH += SEC_HEAD_H + (report.ranking.length * 42 + 24) + 24;
  if (hasHighlights) estH += SEC_HEAD_H + 96 + 24;
  if (hasKeys) estH += SEC_HEAD_H + (report.input.topShortcuts.length > 0 ? 154 : 96) + 24;
  if (hasMouse) estH += SEC_HEAD_H + 114 + 24;
  estH += 94 + 38; // 总结卡 + 页脚留白

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(W * SCALE);
  canvas.height = Math.round(estH * SCALE);
  const ctx = canvas.getContext('2d')!;
  ctx.scale(SCALE, SCALE);
  ctx.textBaseline = 'alphabetic';

  // 背景
  ctx.fillStyle = p.bg;
  ctx.fillRect(0, 0, W, estH);

  let y = PAD;

  // ── Hero 卡 ──
  fillRoundRect(ctx, PAD, y, CW, heroH, 16, p.heroBg, p.heroBorder);
  ctx.font = `700 12px ${FONT_STACK}`;
  ctx.fillStyle = p.accentStrong;
  ctx.fillText(`ClipFlow · ${reportKindLabel(report.kind, isZh)}`, PAD + 20, y + 30);

  ctx.font = `700 22px ${FONT_STACK}`;
  ctx.fillStyle = p.text;
  ctx.fillText(report.title, PAD + 20, y + 60);

  if (report.periodOrdinal) {
    ctx.font = `400 12px ${FONT_STACK}`;
    ctx.fillStyle = p.text2;
    const ordText = isZh
      ? report.kind === 'week'
        ? `这是记录在一起的第 ${report.periodOrdinal} 周`
        : report.kind === 'month'
          ? `这是记录在一起的第 ${report.periodOrdinal} 个月`
          : `这是记录在一起的第 ${report.periodOrdinal} 年`
      : `Period #${report.periodOrdinal}`;
    ctx.fillText(ordText, PAD + 20, y + 80);
  }

  // 主时长大数字
  const durParts = formatReportDurationParts(report.totalSecs);
  let dx = PAD + 20;
  const dy = y + 132;
  if (durParts.hours > 0) {
    ctx.font = `700 36px ${FONT_STACK}`;
    ctx.fillStyle = p.text;
    const hs = String(durParts.hours);
    ctx.fillText(hs, dx, dy);
    dx += ctx.measureText(hs).width + 4;
    ctx.font = `500 14px ${FONT_STACK}`;
    ctx.fillStyle = p.text2;
    const hu = isZh ? '小时' : 'h';
    ctx.fillText(hu, dx, dy - 2);
    dx += ctx.measureText(hu).width + 10;
  }
  ctx.font = `700 36px ${FONT_STACK}`;
  ctx.fillStyle = p.text;
  const ms = String(durParts.minutes);
  ctx.fillText(ms, dx, dy);
  dx += ctx.measureText(ms).width + 4;
  ctx.font = `500 14px ${FONT_STACK}`;
  ctx.fillStyle = p.text2;
  ctx.fillText(isZh ? '分' : 'm', dx, dy - 2);

  // 对比胶囊 + 趣味换算胶囊（超宽时自动折行，绝不溢出 Hero 卡片）
  let px = PAD + 20;
  const py = y + 148;
  if (deltaPill) {
    px += drawPill(ctx, px, py, deltaPill, p.surface, p.accentStrong, p.border) + 8;
  }
  if (hasFunChip) {
    if (heroPillsWrapped) {
      drawPill(ctx, PAD + 20, py + 30, report.screenFunChip, p.surface, p.text2, p.border);
    } else {
      drawPill(ctx, px, py, report.screenFunChip, p.surface, p.text2, p.border);
    }
  }
  y += heroH + 24;

  // ── 01 概览 (3x2 KPI 网格) ──
  y = drawSectionHeader(ctx, p, PAD, y + 10, '01', isZh ? '概览' : 'Overview');
  const kpiGap = 10;
  const kpiW = (CW - kpiGap * 2) / 3;
  const kpiH = 76;
  const activeDenom = Math.max(1, report.activeDays);
  const kpis = [
    {
      label: isZh ? '日均屏幕时间' : 'Daily Avg',
      val: `${(report.dailyAvgSecs / 3600).toFixed(1)}`,
      unit: isZh ? '小时' : 'h',
      sub: report.busiestDay
        ? isZh
          ? `最多 ${formatReportDuration(report.busiestDay.secs, true)}`
          : `Peak ${formatReportDuration(report.busiestDay.secs, false)}`
        : '—',
    },
    {
      label: isZh ? '有记录的天数' : 'Active Days',
      val: `${report.activeDays}`,
      unit: `/${report.totalDays} ${isZh ? '天' : 'd'}`,
      sub: report.avgFirstUseHhmm
        ? isZh
          ? `平均 ${report.avgFirstUseHhmm} 开始`
          : `Avg start ${report.avgFirstUseHhmm}`
        : '—',
    },
    {
      label: isZh ? '按键' : 'Keys',
      val: formatReportCount(report.input.keys, isZh),
      unit: isZh ? '次' : '',
      sub: isZh
        ? `日均 ${formatReportCount(report.input.keys / activeDenom, true)}`
        : `${formatReportCount(report.input.keys / activeDenom, false)}/day`,
    },
    {
      label: isZh ? '点击' : 'Clicks',
      val: formatReportCount(report.input.totalClicks, isZh),
      unit: isZh ? '次' : '',
      sub: isZh
        ? `日均 ${formatReportCount(report.input.totalClicks / activeDenom, true)}`
        : `${formatReportCount(report.input.totalClicks / activeDenom, false)}/day`,
    },
    {
      label: isZh ? '鼠标里程' : 'Mouse',
      val: formatReportDistance(report.input.mouseMm),
      unit: '',
      sub: isZh
        ? `日均 ${formatReportDistance(report.input.mouseMm / activeDenom)}`
        : `${formatReportDistance(report.input.mouseMm / activeDenom)}/day`,
    },
    {
      label: isZh ? '滚轮' : 'Scroll',
      val: formatReportCount(report.input.scrollTicks, isZh),
      unit: isZh ? '格' : '',
      sub: isZh
        ? `日均 ${formatReportCount(report.input.scrollTicks / activeDenom, true)}`
        : `${formatReportCount(report.input.scrollTicks / activeDenom, false)}/day`,
    },
  ];
  kpis.forEach((k, idx) => {
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    const kx = PAD + col * (kpiW + kpiGap);
    const ky = y + row * (kpiH + kpiGap);
    fillRoundRect(ctx, kx, ky, kpiW, kpiH, 12, p.surface, p.border);
    ctx.font = `500 11px ${FONT_STACK}`;
    ctx.fillStyle = p.text2;
    ctx.fillText(k.label, kx + 12, ky + 22);

    ctx.font = `700 18px ${FONT_STACK}`;
    ctx.fillStyle = p.text;
    ctx.fillText(k.val, kx + 12, ky + 46);
    if (k.unit) {
      const vw = ctx.measureText(k.val).width;
      ctx.font = `400 11px ${FONT_STACK}`;
      ctx.fillStyle = p.text2;
      ctx.fillText(k.unit, kx + 15 + vw, ky + 45);
    }
    ctx.font = `400 10.5px ${FONT_STACK}`;
    ctx.fillStyle = p.text3;
    drawEllipsis(ctx, k.sub, kx + 12, ky + 65, kpiW - 22);
  });
  y += kpiH * 2 + kpiGap + 24;

  // ── 02 每一天 / 每个月（堆叠柱图） ──
  y = drawSectionHeader(
    ctx,
    p,
    PAD,
    y + 10,
    '02',
    report.kind === 'year' ? (isZh ? '每个月' : 'Monthly Breakdown') : isZh ? '每一天' : 'Daily Breakdown',
  );
  fillRoundRect(ctx, PAD, y, CW, 178, 12, p.surface, p.border);
  const chartX = PAD + 16;
  const chartY = y + 20;
  const chartW = CW - 32;
  const chartH = 104;
  const bars = buildPeriodBars(report, isZh, 'long');
  const maxBarSecs = Math.max(3600, ...bars.map((b) => b.secs));
  // 水平细线
  ctx.strokeStyle = p.border;
  ctx.lineWidth = 1;
  for (let g = 0; g <= 2; g++) {
    const gy = chartY + (chartH * g) / 2;
    ctx.beginPath();
    ctx.moveTo(chartX, gy);
    ctx.lineTo(chartX + chartW, gy);
    ctx.stroke();
  }
  const nBars = Math.max(1, bars.length);
  const slotW = chartW / nBars;
  const barW = Math.max(4, Math.min(28, slotW * 0.6));
  bars.forEach((b, idx) => {
    const bx = chartX + idx * slotW + (slotW - barW) / 2;
    let curY = chartY + chartH;
    b.perAppSecs.forEach((sec, appIdx) => {
      if (sec <= 0) return;
      const sh = (sec / maxBarSecs) * chartH;
      curY -= sh;
      ctx.fillStyle = reportDataColor(appIdx);
      ctx.fillRect(bx, curY, barW, Math.max(1, sh - 0.8));
    });
    if (b.otherSecs > 0) {
      const sh = (b.otherSecs / maxBarSecs) * chartH;
      curY -= sh;
      ctx.fillStyle = p.borderStrong;
      ctx.fillRect(bx, curY, barW, Math.max(1, sh));
    }
    if (b.showLabel) {
      ctx.font = `400 10px ${FONT_STACK}`;
      ctx.fillStyle = p.text3;
      const lw = ctx.measureText(b.label).width;
      ctx.fillText(b.label, bx + barW / 2 - lw / 2, chartY + chartH + 16);
    }
  });
  // 图例
  let lx = chartX;
  const ly = y + 162;
  ctx.font = `400 10.5px ${FONT_STACK}`;
  report.topStackApps.slice(0, 4).forEach((app, i) => {
    const lbl = maskedAppLabel(app, i, hideApps, isZh);
    const shortLbl = lbl.length > 10 ? `${lbl.slice(0, 9)}…` : lbl;
    const lw = ctx.measureText(shortLbl).width;
    if (lx + 14 + lw > PAD + CW - 44) return;
    fillRoundRect(ctx, lx, ly - 8, 8, 8, 2, reportDataColor(i));
    ctx.fillStyle = p.text2;
    ctx.fillText(shortLbl, lx + 12, ly);
    lx += 22 + lw;
  });
  y += 178 + 24;

  // ── 03 一天里的节奏 (24h 分布) ──
  y = drawSectionHeader(ctx, p, PAD, y + 10, '03', isZh ? '一天里的节奏' : 'Hourly Rhythm');
  fillRoundRect(ctx, PAD, y, CW, 126, 12, p.surface, p.border);
  const hX = PAD + 16;
  const hY = y + 20;
  const hW = CW - 32;
  const hH = 74;
  const maxHr = Math.max(60, ...report.hourly);
  const peakHr = report.hourly.reduce((best, v, i, arr) => (v > (arr[best] ?? 0) ? i : best), 0);
  const hSlot = hW / 24;
  const hBar = Math.max(5, hSlot * 0.62);
  report.hourly.forEach((sec, hr) => {
    const bh = sec > 0 ? Math.max(3, (sec / maxHr) * hH) : 2;
    const bx = hX + hr * hSlot + (hSlot - hBar) / 2;
    const by = hY + hH - bh;
    fillRoundRect(
      ctx,
      bx,
      by,
      hBar,
      bh,
      3,
      sec <= 0 ? p.surface2 : hr === peakHr ? p.accent : p.borderStrong,
    );
    if (hr % 6 === 0 || hr === 23) {
      ctx.font = `400 10px ${FONT_STACK}`;
      ctx.fillStyle = p.text3;
      const lbl = `${String(hr).padStart(2, '0')}:00`;
      ctx.fillText(lbl, Math.min(hX + hW - 28, bx), hY + hH + 18);
    }
  });
  y += 126 + 24;

  // ── 04 最爱应用 ──
  if (hasRanking) {
    y = drawSectionHeader(ctx, p, PAD, y + 10, '04', isZh ? '最爱应用' : 'Top Apps');
    const cardH = report.ranking.length * 42 + 24;
    fillRoundRect(ctx, PAD, y, CW, cardH, 12, p.surface, p.border);
    report.ranking.forEach((app, i) => {
      const ry = y + 16 + i * 42;
      const color = reportDataColor(i);
      const img = icons.get(app.appId);
      if (img && !hideApps) {
        ctx.save();
        roundRectPath(ctx, PAD + 16, ry + 2, 24, 24, 6);
        ctx.clip();
        ctx.drawImage(img, PAD + 16, ry + 2, 24, 24);
        ctx.restore();
      } else {
        fillRoundRect(ctx, PAD + 16, ry + 2, 24, 24, 6, color);
        ctx.font = `700 11px ${FONT_STACK}`;
        ctx.fillStyle = '#FFFFFF';
        const tag = hideApps ? String(i + 1) : (app.displayName.slice(0, 1) || '?').toUpperCase();
        const tw = ctx.measureText(tag).width;
        ctx.fillText(tag, PAD + 28 - tw / 2, ry + 18);
      }

      const name = maskedAppLabel(app, i, hideApps, isZh);
      ctx.font = `600 13px ${FONT_STACK}`;
      ctx.fillStyle = p.text;
      drawEllipsis(ctx, name, PAD + 50, ry + 15, CW - 190);

      const durText = formatReportDuration(app.secs, isZh);
      const pctText = `${Math.round(app.sharePct)}%`;
      ctx.font = `600 12px ${FONT_STACK}`;
      ctx.fillStyle = p.text;
      const dtw = ctx.measureText(durText).width;
      ctx.fillText(durText, PAD + CW - 52 - dtw, ry + 15);
      ctx.font = `400 11px ${FONT_STACK}`;
      ctx.fillStyle = p.text3;
      const ptw = ctx.measureText(pctText).width;
      ctx.fillText(pctText, PAD + CW - 16 - ptw, ry + 15);

      // 进度条
      const trackX = PAD + 50;
      const trackW = CW - 66;
      fillRoundRect(ctx, trackX, ry + 24, trackW, 5, 2.5, p.surface2);
      const fillW = Math.max(4, (app.sharePct / 100) * trackW);
      fillRoundRect(ctx, trackX, ry + 24, fillW, 5, 2.5, color);
    });
    y += cardH + 24;
  }

  // ── 05 高光时刻 ──
  if (hasHighlights) {
    y = drawSectionHeader(ctx, p, PAD, y + 10, '05', isZh ? '高光时刻' : 'Highlights');
    const items: { label: string; val: string; sub: string }[] = [];
    if (report.busiestDay) {
      items.push({
        label: isZh ? '最忙的一天' : 'Busiest Day',
        val: formatReportDuration(report.busiestDay.secs, isZh),
        sub: `${shortMonthDay(report.busiestDay.dayKey)} · ${weekdayShortLabel(report.busiestDay.weekday, isZh)}`,
      });
    }
    if (report.latestUse) {
      items.push({
        label: isZh ? '最晚的一次' : 'Latest Session',
        val: report.latestUse.clockHhmm,
        sub: shortMonthDay(report.latestUse.dayKey),
      });
    }
    if (report.longestFocus) {
      items.push({
        label: isZh ? '最长一次专注' : 'Longest Focus',
        val: formatReportDuration(report.longestFocus.secs, isZh),
        sub: maskedFocusAppLabel(
          report.longestFocus.appName,
          report.longestFocus.stage,
          hideApps,
          isZh,
        ),
      });
    }
    const cols = Math.max(1, items.length);
    const hw = (CW - (cols - 1) * 10) / cols;
    items.forEach((it, i) => {
      const ix = PAD + i * (hw + 10);
      fillRoundRect(ctx, ix, y, hw, 86, 12, p.surface, p.border);
      ctx.font = `500 11px ${FONT_STACK}`;
      ctx.fillStyle = p.text2;
      ctx.fillText(it.label, ix + 12, y + 24);
      ctx.font = `700 17px ${FONT_STACK}`;
      ctx.fillStyle = p.text;
      drawEllipsis(ctx, it.val, ix + 12, y + 50, hw - 22);
      ctx.font = `400 11px ${FONT_STACK}`;
      ctx.fillStyle = p.text3;
      drawEllipsis(ctx, it.sub, ix + 12, y + 70, hw - 22);
    });
    y += 96 + 24;
  }

  // ── 06 键盘 ──
  if (hasKeys) {
    y = drawSectionHeader(ctx, p, PAD, y + 10, '06', isZh ? '键盘' : 'Keyboard');
    const kh = report.input.topShortcuts.length > 0 ? 154 : 96;
    fillRoundRect(ctx, PAD, y, CW, kh, 12, p.surface, p.border);
    ctx.font = `700 24px ${FONT_STACK}`;
    ctx.fillStyle = p.text;
    const ks = formatReportCount(report.input.keys, isZh);
    ctx.fillText(ks, PAD + 16, y + 40);
    const ksw = ctx.measureText(ks).width;
    ctx.font = `400 12px ${FONT_STACK}`;
    ctx.fillStyle = p.text2;
    ctx.fillText(isZh ? '次按键' : 'keystrokes', PAD + 22 + ksw, y + 39);

    ctx.font = `400 12px ${FONT_STACK}`;
    ctx.fillStyle = p.text2;
    drawEllipsis(ctx, report.keysFunLine, PAD + 16, y + 64, CW - 32);

    if (report.input.topShortcuts.length > 0) {
      let sx = PAD + 16;
      const sy = y + 92;
      report.input.topShortcuts.slice(0, 4).forEach((sc) => {
        const label = `${sc.combo} · ${sc.count}`;
        ctx.font = `600 11px ${FONT_STACK}`;
        const tw = ctx.measureText(label).width + 18;
        if (sx + tw > PAD + CW - 16) return;
        fillRoundRect(ctx, sx, sy, tw, 26, 6, p.surface2, p.borderStrong);
        ctx.fillStyle = p.text;
        ctx.fillText(label, sx + 9, sy + 17);
        sx += tw + 8;
      });
    }
    y += kh + 24;
  }

  // ── 07 鼠标 ──
  if (hasMouse) {
    y = drawSectionHeader(ctx, p, PAD, y + 10, '07', isZh ? '鼠标' : 'Mouse');
    fillRoundRect(ctx, PAD, y, CW, 114, 12, p.surface, p.border);
    const cols = [
      { label: isZh ? '鼠标里程' : 'Distance', val: formatReportDistance(report.input.mouseMm) },
      { label: isZh ? '总点击' : 'Clicks', val: formatReportCount(report.input.totalClicks, isZh) },
      { label: isZh ? '滚轮格数' : 'Scrolls', val: formatReportCount(report.input.scrollTicks, isZh) },
    ];
    const cw3 = (CW - 32) / 3;
    cols.forEach((c, idx) => {
      const cx = PAD + 16 + idx * cw3;
      ctx.font = `500 11px ${FONT_STACK}`;
      ctx.fillStyle = p.text2;
      ctx.fillText(c.label, cx, y + 28);
      ctx.font = `700 19px ${FONT_STACK}`;
      ctx.fillStyle = p.text;
      ctx.fillText(c.val, cx, y + 54);
    });
    ctx.font = `400 12px ${FONT_STACK}`;
    ctx.fillStyle = p.text2;
    drawEllipsis(ctx, `${report.mouseFunLine} · ${report.scrollFunLine}`, PAD + 16, y + 90, CW - 32);
    y += 114 + 24;
  }

  // ── 结尾总结 ──
  const quote = hideApps ? report.anonymousSummaryLine : report.summaryLine;
  fillRoundRect(ctx, PAD, y, CW, 84, 14, p.heroBg, p.heroBorder);
  ctx.font = `600 14px ${FONT_STACK}`;
  ctx.fillStyle = p.text;
  const qLines = wrapLines(ctx, `“${quote}”`, CW - 40, 2);
  qLines.forEach((line, i) => {
    ctx.fillText(line, PAD + 20, y + 36 + i * 24);
  });
  y += 94;

  // 页脚
  ctx.font = `500 11px ${FONT_STACK}`;
  ctx.fillStyle = p.text3;
  const foot = hideApps
    ? 'ClipFlow · Screen Time · Privacy Mode'
    : 'ClipFlow · Screen Time';
  const fw = ctx.measureText(foot).width;
  ctx.fillText(foot, W / 2 - fw / 2, y + 18);

  return canvasToPngBytes(canvas);
}

/** 导出单张 9:16 竖屏分享卡片 PNG（360×640 × 3 = 1080×1920）。 */
export async function renderSingleCardPng(
  report: PeriodReportPayload,
  cardIndex: number,
  opts: { theme: ReportTheme; hideApps: boolean; isZh: boolean },
): Promise<number[]> {
  try {
    return await renderSingleCardPngInner(report, cardIndex, opts, false);
  } catch {
    return renderSingleCardPngInner(report, cardIndex, opts, true);
  }
}

async function renderSingleCardPngInner(
  report: PeriodReportPayload,
  cardIndex: number,
  opts: { theme: ReportTheme; hideApps: boolean; isZh: boolean },
  skipIcons: boolean,
): Promise<number[]> {
  const p = paletteOf(opts.theme);
  const { hideApps, isZh } = opts;
  const icons = await loadIcons(report, hideApps || skipIcons);

  const W = 360;
  const H = 640;
  const SCALE = 3;
  const PAD = 28;
  const CW = W - PAD * 2;

  const canvas = document.createElement('canvas');
  canvas.width = W * SCALE;
  canvas.height = H * SCALE;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(SCALE, SCALE);
  ctx.textBaseline = 'alphabetic';

  ctx.fillStyle = cardIndex === 0 || cardIndex === 5 ? p.heroBg : p.bg;
  ctx.fillRect(0, 0, W, H);

  // 顶栏
  ctx.font = `700 12px ${FONT_STACK}`;
  ctx.fillStyle = p.accentStrong;
  ctx.fillText(`ClipFlow · ${reportKindLabel(report.kind, isZh)}`, PAD, 42);
  ctx.font = `400 11px ${FONT_STACK}`;
  ctx.fillStyle = p.text2;
  const tw = ctx.measureText(report.title).width;
  ctx.fillText(report.title, W - PAD - tw, 42);

  if (cardIndex === 0) {
    // 卡片 1：总览封面
    ctx.font = `600 14px ${FONT_STACK}`;
    ctx.fillStyle = p.text2;
    ctx.fillText(isZh ? '这段时间的屏幕陪伴' : 'Total Screen Time', PAD, 138);

    const dur = formatReportDuration(report.totalSecs, isZh);
    ctx.font = `700 40px ${FONT_STACK}`;
    ctx.fillStyle = p.text;
    drawEllipsis(ctx, dur, PAD, 196, CW);

    const delta = formatDeltaPill(report.kind, report.deltaSecs, report.prevTotalSecs, isZh);
    if (delta) {
      drawPill(ctx, PAD, 224, delta, p.surface, p.accentStrong, p.border);
    }
    drawPill(ctx, PAD, 260, report.screenFunChip, p.surface, p.text2, p.border);

    // 底部 3 个摘要卡
    const stats = [
      { label: isZh ? '日均时长' : 'Daily Avg', val: formatReportDuration(report.dailyAvgSecs, isZh) },
      { label: isZh ? '活跃天数' : 'Active Days', val: `${report.activeDays} / ${report.totalDays}` },
      { label: isZh ? '总按键' : 'Keystrokes', val: formatReportCount(report.input.keys, isZh) },
    ];
    stats.forEach((s, idx) => {
      const sy = 360 + idx * 68;
      fillRoundRect(ctx, PAD, sy, CW, 56, 12, p.surface, p.border);
      ctx.font = `500 12px ${FONT_STACK}`;
      ctx.fillStyle = p.text2;
      ctx.fillText(s.label, PAD + 16, sy + 33);
      ctx.font = `700 16px ${FONT_STACK}`;
      ctx.fillStyle = p.text;
      const vw = ctx.measureText(s.val).width;
      ctx.fillText(s.val, PAD + CW - 16 - vw, sy + 34);
    });
  } else if (cardIndex === 1) {
    // 卡片 2：每一天 / 每个月
    ctx.font = `700 24px ${FONT_STACK}`;
    ctx.fillStyle = p.text;
    ctx.fillText(
      report.kind === 'year' ? (isZh ? '每个月的节奏' : 'Monthly Rhythm') : isZh ? '每一天的节奏' : 'Daily Rhythm',
      PAD,
      108,
    );
    ctx.font = `400 13px ${FONT_STACK}`;
    ctx.fillStyle = p.text2;
    ctx.fillText(
      isZh
        ? `日均 ${formatReportDuration(report.dailyAvgSecs, true)} · 活跃 ${report.activeDays} 天`
        : `Daily avg ${formatReportDuration(report.dailyAvgSecs, false)} · ${report.activeDays} active days`,
      PAD,
      134,
    );

    fillRoundRect(ctx, PAD, 168, CW, 290, 14, p.surface, p.border);
    const bars = buildPeriodBars(report, isZh, 'card');
    const maxS = Math.max(3600, ...bars.map((b) => b.secs));
    const slotW = (CW - 32) / Math.max(1, bars.length);
    const bw = Math.max(6, Math.min(26, slotW * 0.6));
    bars.forEach((b, idx) => {
      const bx = PAD + 16 + idx * slotW + (slotW - bw) / 2;
      let cy = 416;
      b.perAppSecs.forEach((sec, ai) => {
        if (sec <= 0) return;
        const sh = (sec / maxS) * 210;
        cy -= sh;
        ctx.fillStyle = reportDataColor(ai);
        ctx.fillRect(bx, cy, bw, Math.max(1, sh - 1));
      });
      if (b.otherSecs > 0) {
        const sh = (b.otherSecs / maxS) * 210;
        cy -= sh;
        ctx.fillStyle = p.borderStrong;
        ctx.fillRect(bx, cy, bw, Math.max(1, sh));
      }
      if (b.showLabel) {
        ctx.font = `400 10px ${FONT_STACK}`;
        ctx.fillStyle = p.text3;
        const lw = ctx.measureText(b.label).width;
        ctx.fillText(b.label, bx + bw / 2 - lw / 2, 438);
      }
    });
  } else if (cardIndex === 2) {
    // 卡片 3：最爱应用
    ctx.font = `700 24px ${FONT_STACK}`;
    ctx.fillStyle = p.text;
    ctx.fillText(isZh ? '最常相伴的应用' : 'Top Applications', PAD, 108);
    ctx.font = `400 13px ${FONT_STACK}`;
    ctx.fillStyle = p.text2;
    ctx.fillText(hideApps ? (isZh ? '隐私模式已隐藏名称与图标' : 'App names hidden') : isZh ? '按投入时间排序' : 'Sorted by time spent', PAD, 134);

    report.ranking.slice(0, 6).forEach((app, i) => {
      const ry = 166 + i * 68;
      fillRoundRect(ctx, PAD, ry, CW, 56, 12, p.surface, p.border);
      const color = reportDataColor(i);
      const img = icons.get(app.appId);
      if (img && !hideApps) {
        ctx.save();
        roundRectPath(ctx, PAD + 14, ry + 14, 28, 28, 7);
        ctx.clip();
        ctx.drawImage(img, PAD + 14, ry + 14, 28, 28);
        ctx.restore();
      } else {
        fillRoundRect(ctx, PAD + 14, ry + 14, 28, 28, 7, color);
        ctx.font = `700 12px ${FONT_STACK}`;
        ctx.fillStyle = '#FFFFFF';
        const tag = hideApps ? String(i + 1) : app.displayName.slice(0, 1).toUpperCase();
        ctx.fillText(tag, PAD + 24, ry + 32);
      }
      ctx.font = `600 13px ${FONT_STACK}`;
      ctx.fillStyle = p.text;
      drawEllipsis(ctx, maskedAppLabel(app, i, hideApps, isZh), PAD + 52, ry + 26, CW - 140);
      const dur = formatReportDuration(app.secs, isZh);
      ctx.font = `600 12px ${FONT_STACK}`;
      ctx.fillStyle = p.text2;
      const dw = ctx.measureText(dur).width;
      ctx.fillText(dur, PAD + CW - 14 - dw, ry + 26);

      fillRoundRect(ctx, PAD + 52, ry + 37, CW - 66, 5, 2.5, p.surface2);
      fillRoundRect(ctx, PAD + 52, ry + 37, Math.max(4, (app.sharePct / 100) * (CW - 66)), 5, 2.5, color);
    });
  } else if (cardIndex === 3) {
    // 卡片 4：高光时刻
    ctx.font = `700 24px ${FONT_STACK}`;
    ctx.fillStyle = p.text;
    ctx.fillText(isZh ? '高光时刻' : 'Highlights', PAD, 108);
    const cards = [
      report.busiestDay && {
        k: isZh ? '最忙的一天' : 'Busiest Day',
        v: formatReportDuration(report.busiestDay.secs, isZh),
        s: `${shortMonthDay(report.busiestDay.dayKey)} · ${weekdayShortLabel(report.busiestDay.weekday, isZh)}`,
      },
      report.longestFocus && {
        k: isZh ? '最长一次专注' : 'Longest Focus',
        v: formatReportDuration(report.longestFocus.secs, isZh),
        s: maskedFocusAppLabel(report.longestFocus.appName, report.longestFocus.stage, hideApps, isZh),
      },
      report.latestUse && {
        k: isZh ? '最晚的一次' : 'Latest Session',
        v: report.latestUse.clockHhmm,
        s: shortMonthDay(report.latestUse.dayKey),
      },
    ].filter(Boolean) as { k: string; v: string; s: string }[];
    cards.forEach((c, i) => {
      const cy = 160 + i * 130;
      fillRoundRect(ctx, PAD, cy, CW, 112, 14, p.surface, p.border);
      ctx.font = `500 12px ${FONT_STACK}`;
      ctx.fillStyle = p.text2;
      ctx.fillText(c.k, PAD + 20, cy + 32);
      ctx.font = `700 28px ${FONT_STACK}`;
      ctx.fillStyle = p.text;
      drawEllipsis(ctx, c.v, PAD + 20, cy + 70, CW - 40);
      ctx.font = `400 12px ${FONT_STACK}`;
      ctx.fillStyle = p.text3;
      drawEllipsis(ctx, c.s, PAD + 20, cy + 94, CW - 40);
    });
  } else if (cardIndex === 4) {
    // 卡片 5：键鼠印记
    ctx.font = `700 24px ${FONT_STACK}`;
    ctx.fillStyle = p.text;
    ctx.fillText(isZh ? '键盘与鼠标' : 'Keyboard & Mouse', PAD, 108);

    const blocks = [
      { k: isZh ? '累计按键' : 'Keystrokes', v: formatReportCount(report.input.keys, isZh), s: report.keysFunLine },
      { k: isZh ? '鼠标里程' : 'Mouse Distance', v: formatReportDistance(report.input.mouseMm), s: report.mouseFunLine },
      { k: isZh ? '滚轮与点击' : 'Clicks & Scroll', v: `${formatReportCount(report.input.totalClicks, isZh)} / ${formatReportCount(report.input.scrollTicks, isZh)}`, s: report.scrollFunLine },
    ];
    blocks.forEach((b, i) => {
      const by = 160 + i * 136;
      fillRoundRect(ctx, PAD, by, CW, 118, 14, p.surface, p.border);
      ctx.font = `500 12px ${FONT_STACK}`;
      ctx.fillStyle = p.text2;
      ctx.fillText(b.k, PAD + 20, by + 30);
      ctx.font = `700 26px ${FONT_STACK}`;
      ctx.fillStyle = p.text;
      drawEllipsis(ctx, b.v, PAD + 20, by + 68, CW - 40);
      ctx.font = `400 12px ${FONT_STACK}`;
      ctx.fillStyle = p.text2;
      drawEllipsis(ctx, b.s, PAD + 20, by + 96, CW - 40);
    });
  } else {
    // 卡片 6：温暖总结
    const quote = hideApps ? report.anonymousSummaryLine : report.summaryLine;
    ctx.font = `700 44px ${FONT_STACK}`;
    ctx.fillStyle = p.accent;
    ctx.fillText('“', PAD, 210);

    ctx.font = `700 24px ${FONT_STACK}`;
    ctx.fillStyle = p.text;
    const lines = wrapLines(ctx, quote, CW, 5);
    lines.forEach((line, i) => {
      ctx.fillText(line, PAD, 256 + i * 38);
    });

    ctx.font = `500 13px ${FONT_STACK}`;
    ctx.fillStyle = p.text2;
    ctx.fillText(isZh ? '你和电脑的每一天，都值得被记住。' : 'Every day deserves to be remembered.', PAD, 492);
  }

  // 页脚
  ctx.font = `500 11px ${FONT_STACK}`;
  ctx.fillStyle = p.text3;
  const foot = hideApps ? 'ClipFlow · Privacy Mode' : 'ClipFlow · Screen Time';
  const fw = ctx.measureText(foot).width;
  ctx.fillText(foot, W / 2 - fw / 2, H - 28);

  return canvasToPngBytes(canvas);
}
