// 1:1 复刻 yabbistir 的内置转换器、检测器、颜色换算、UUID v4/v7、语法高亮、
// 相对时间、主机首字母色块与 Shift 轻按检测（纯 TypeScript，零外部依赖）。

import type { ClipItem } from '@/lib/types';

export interface RGBA {
  r: number;
  g: number;
  b: number;
  a: number;
}

const shortNum = (v: number) => String(Number(v.toFixed(3)));

/** 解析 #RGB / #RRGGBB / #RRGGBBAA / rgb() / rgba() / hsl() / hsla() */
export function parseColor(input: string): RGBA | null {
  const s = input.trim();
  const hex = s.match(/^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hex) {
    const h = hex[1]!;
    if (h.length === 3) {
      return {
        r: parseInt(h[0]! + h[0]!, 16),
        g: parseInt(h[1]! + h[1]!, 16),
        b: parseInt(h[2]! + h[2]!, 16),
        a: 1,
      };
    }
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }
  const rgbMatch = s.match(/^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    if (r > 255 || g > 255 || b > 255) return null;
    let a = 1;
    if (rgbMatch[4]) {
      a = rgbMatch[4].endsWith('%') ? parseFloat(rgbMatch[4]) / 100 : parseFloat(rgbMatch[4]);
      if (Number.isNaN(a)) return null;
      a = Math.max(0, Math.min(1, a));
    }
    return { r, g, b, a };
  }
  const hslMatch = s.match(/^hsla?\(\s*(-?\d+(?:\.\d+)?)(?:deg)?\s*[, ]\s*(\d+(?:\.\d+)?)%\s*[, ]\s*(\d+(?:\.\d+)?)%(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i);
  if (hslMatch) {
    const h = (((parseFloat(hslMatch[1]!) % 360) + 360) % 360) / 360;
    const sat = Math.max(0, Math.min(100, parseFloat(hslMatch[2]!))) / 100;
    const l = Math.max(0, Math.min(100, parseFloat(hslMatch[3]!))) / 100;
    let a = 1;
    if (hslMatch[4]) {
      a = hslMatch[4].endsWith('%') ? parseFloat(hslMatch[4]) / 100 : parseFloat(hslMatch[4]);
      if (Number.isNaN(a)) return null;
      a = Math.max(0, Math.min(1, a));
    }
    const hue2rgb = (p: number, q: number, t: number) => {
      let tt = t;
      if (tt < 0) tt += 1;
      if (tt > 1) tt -= 1;
      if (tt < 1 / 6) return p + (q - p) * 6 * tt;
      if (tt < 1 / 2) return q;
      if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
      return p;
    };
    const q = l < 0.5 ? l * (1 + sat) : l + sat - l * sat;
    const p = 2 * l - q;
    return {
      r: Math.round((sat === 0 ? l : hue2rgb(p, q, h + 1 / 3)) * 255),
      g: Math.round((sat === 0 ? l : hue2rgb(p, q, h)) * 255),
      b: Math.round((sat === 0 ? l : hue2rgb(p, q, h - 1 / 3)) * 255),
      a,
    };
  }
  return null;
}

export function formatHex({ r, g, b, a }: RGBA): string {
  const base = `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  return a < 1 ? `${base}${Math.round(a * 255).toString(16).padStart(2, '0').toUpperCase()}` : base;
}

export function formatRgb({ r, g, b, a }: RGBA): string {
  return a < 1 ? `rgba(${r}, ${g}, ${b}, ${shortNum(a)})` : `rgb(${r}, ${g}, ${b})`;
}

export function colorHslParts({ r, g, b }: RGBA): { h: number; s: number; l: number } {
  const red = r / 255;
  const green = g / 255;
  const blue = b / 255;
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const lightness = (max + min) / 2;
  const delta = max - min;
  let hue = 0;
  let saturation = 0;
  if (delta > 0) {
    saturation = delta / (1 - Math.abs(2 * lightness - 1));
    if (max === red) hue = 60 * (((green - blue) / delta) % 6);
    else if (max === green) hue = 60 * ((blue - red) / delta + 2);
    else hue = 60 * ((red - green) / delta + 4);
  }
  if (hue < 0) hue += 360;
  return {
    h: Math.round(hue) % 360,
    s: Math.round(saturation * 100),
    l: Math.round(lightness * 100),
  };
}

export function formatHsl(c: RGBA): string {
  const { h, s, l } = colorHslParts(c);
  const body = `${h}, ${s}%, ${l}%`;
  return c.a < 1 ? `hsla(${body}, ${shortNum(c.a)})` : `hsl(${body})`;
}

/** CSS Color 4 OKLCH（Björn Ottosson OKLab，1:1 对齐 yabbistir color.ts） */
export function formatOklch({ r, g, b, a }: RGBA): string {
  const linear = (ch: number) => {
    const c = ch / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const lr = linear(r);
  const lg = linear(g);
  const lb = linear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const chroma = Math.sqrt(A * A + B * B);
  let hue = (Math.atan2(B, A) * 180) / Math.PI;
  if (hue < 0) hue += 360;
  const body = `${(L * 100).toFixed(1)}% ${chroma.toFixed(3)} ${chroma < 0.0005 ? '0' : hue.toFixed(1)}`;
  return a < 1 ? `oklch(${body} / ${shortNum(a)})` : `oklch(${body})`;
}

export function formatSwiftUI({ r, g, b, a }: RGBA): string {
  const body = `red: ${shortNum(r / 255)}, green: ${shortNum(g / 255)}, blue: ${shortNum(b / 255)}`;
  return a < 1 ? `Color(${body}, opacity: ${shortNum(a)})` : `Color(${body})`;
}

// ───────────────────────── Base64 ─────────────────────────

const BASE64_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

/** 1:1 复刻 yabbistir Base64 检测：长度 ≥ 8、字符集合法、解码为可打印 UTF-8 ≥ 90% */
export function decodeBase64(input: string): string | null {
  const text = input.trim();
  if (text.length < 8 || !BASE64_RE.test(text)) return null;
  if (text.includes('=') ? text.length % 4 !== 0 : text.length % 4 === 1) return null;
  let standard = text.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  while (standard.length % 4 !== 0) standard += '=';
  let binary: string;
  try {
    binary = atob(standard);
  } catch {
    return null;
  }
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
  const visible = Array.from(decoded).filter((ch) => !/\s/.test(ch));
  if (visible.length === 0) return null;
  const printable = visible.filter((ch) => {
    const code = ch.codePointAt(0)!;
    return code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code < 0xa0) && code !== 0xfffd;
  });
  return printable.length / visible.length >= 0.9 ? decoded : null;
}

export function encodeBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
}

// ───────────────────────── UUID v4 & v7 ─────────────────────────

const bytesToHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const dashUuid = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;

export function uuidV4(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return dashUuid(bytesToHex(bytes));
}

let lastUuidMs = -1;
let uuidCounter = 0;

/** RFC 9562 UUID v7（1:1 对齐 yabbistir uuid/src/index.ts） */
export function uuidV7(): string {
  let ms = Date.now();
  if (ms <= lastUuidMs) {
    ms = lastUuidMs;
    uuidCounter += 1;
    if (uuidCounter > 0xfff) {
      ms += 1;
      uuidCounter = 0;
    }
  } else {
    uuidCounter = crypto.getRandomValues(new Uint16Array(1))[0]! & 0x7ff;
  }
  lastUuidMs = ms;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  for (let i = 0; i < 6; i++) bytes[i] = Math.floor(ms / 2 ** (8 * (5 - i))) & 0xff;
  bytes[6] = 0x70 | (uuidCounter >> 8);
  bytes[7] = uuidCounter & 0xff;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return dashUuid(bytesToHex(bytes));
}

// ───────────────────────── URL & JSON 工具 ─────────────────────────

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'yclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'spm',
  'vd_source',
  'share_source',
  'share_medium',
  'share_plat',
  'share_session_id',
  'share_tag',
  'igsh',
  'igshid',
  'si',
  'ref_src',
  'ref_url',
  '_hsenc',
  '_hsmi',
  'mkt_tok',
]);

/** 去掉常见追踪参数；若原链接没有追踪参数则返回 null */
export function stripTrackingParams(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    let removed = false;
    for (const k of [...u.searchParams.keys()]) {
      const low = k.toLowerCase();
      if (low.startsWith('utm_') || TRACKING_PARAMS.has(low)) {
        u.searchParams.delete(k);
        removed = true;
      }
    }
    return removed ? u.toString() : null;
  } catch {
    return null;
  }
}

export function formatJsonPretty(raw: string): string | null {
  const s = raw.trim();
  if (!(s.startsWith('{') || s.startsWith('['))) return null;
  try {
    const parsed: unknown = JSON.parse(s);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return null;
  }
}

export function formatJsonMinify(raw: string): string | null {
  const s = raw.trim();
  if (!(s.startsWith('{') || s.startsWith('['))) return null;
  try {
    const parsed: unknown = JSON.parse(s);
    const min = JSON.stringify(parsed);
    return min !== s ? min : null;
  } catch {
    return null;
  }
}

export function safeUrlDecode(raw: string): string | null {
  if (!/%[0-9a-f]{2}/i.test(raw)) return null;
  try {
    const decoded = decodeURIComponent(raw);
    return decoded !== raw ? decoded : null;
  } catch {
    return null;
  }
}

// ───────────────────────── 语法高亮与代码识别 ─────────────────────────

export interface SyntaxToken {
  text: string;
  kind: 'keyword' | 'string' | 'number' | 'comment' | 'plain';
}

const SYNTAX_LIMIT = 20_000;
const SYNTAX_KEYWORDS = new Set([
  'select', 'from', 'where', 'insert', 'into', 'update', 'set', 'delete', 'create', 'table', 'alter', 'drop',
  'join', 'on', 'and', 'or', 'not', 'null', 'as', 'order', 'by', 'group', 'limit', 'values', 'returning',
  'true', 'false', 'let', 'var', 'func', 'fn', 'def', 'pub', 'use', 'return', 'if', 'else', 'for', 'while',
  'import', 'export', 'class', 'struct', 'enum', 'const', 'function', 'async', 'await', 'type', 'interface',
]);

/** 1:1 复刻 yabbistir `SyntaxHighlighter.tokens` */
export function highlightCode(text: string): SyntaxToken[] {
  const chars = Array.from(text.slice(0, SYNTAX_LIMIT));
  const tokens: SyntaxToken[] = [];
  let i = 0;

  const push = (t: string, kind: SyntaxToken['kind']) => {
    const last = tokens[tokens.length - 1];
    if (kind === 'plain' && last && last.kind === 'plain') last.text += t;
    else tokens.push({ text: t, kind });
  };
  const scan = (pred: (ch: string) => boolean) => {
    const start = i;
    while (i < chars.length && pred(chars[i]!)) i += 1;
    return chars.slice(start, i).join('');
  };

  while (i < chars.length) {
    const ch = chars[i]!;
    const next = i + 1 < chars.length ? chars[i + 1] : undefined;
    if ((ch === '-' && next === '-') || (ch === '/' && next === '/') || ch === '#') {
      push(scan((c) => c !== '\n' && c !== '\r'), 'comment');
    } else if (ch === "'" || ch === '"') {
      const start = i;
      i += 1;
      while (i < chars.length && chars[i] !== ch && chars[i] !== '\n' && chars[i] !== '\r') {
        i += chars[i] === '\\' ? 2 : 1;
      }
      i = Math.min(i + 1, chars.length);
      push(chars.slice(start, i).join(''), 'string');
    } else if (/[0-9]/.test(ch)) {
      push(scan((c) => /[0-9.]/.test(c)), 'number');
    } else if (/[A-Za-z_]/.test(ch)) {
      const word = scan((c) => /[A-Za-z0-9_]/.test(c));
      push(word, SYNTAX_KEYWORDS.has(word.toLowerCase()) ? 'keyword' : 'plain');
    } else {
      push(ch, 'plain');
      i += 1;
    }
  }
  return tokens;
}

const SHELL_PREFIX_RE = /^(?:git|docker|kubectl|npm|pnpm|yarn|cargo|rustc|brew|curl|ssh|scp|cd|ls|rm|mkdir|chmod|sudo|python3?|pip|uv|node|go|dotnet|winget|powershell|pwsh)\s+\S/i;
const SQL_PREFIX_RE = /^(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|WITH\s+\w+\s+AS)\b/i;
const CODE_TOKEN_RE = /(?:^|\s)(?:const|let|var|function|async|await|import|export|fn|pub\s+fn|def|class|struct|enum|interface|type)\s+[A-Za-z_]|=>|\{\s*\n|;\s*$/;

export function looksLikeCode(text: string): boolean {
  const s = text.trim();
  if (!s || s.length < 4) return false;
  if (SHELL_PREFIX_RE.test(s) || SQL_PREFIX_RE.test(s)) return true;
  if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
    try {
      JSON.parse(s);
      return true;
    } catch {
      /* continue */
    }
  }
  if (/^<[a-z][\w-]*[\s>]/i.test(s) && s.includes('</')) return true;
  return CODE_TOKEN_RE.test(s);
}

// ───────────────────────── 主机首字母色块、分类色点、时间、搜索高亮 ─────────────────────────

/** 1:1 复刻 yabbistir `LetterTile.palette` */
const LETTER_PALETTE = [
  '#5e6ad2',
  '#24292f',
  '#f46800',
  '#362d59',
  '#1d88e5',
  '#2fb551',
];

export function extractHost(urlText: string): string | null {
  try {
    return new URL(urlText.trim()).host || null;
  } catch {
    return null;
  }
}

export function letterTileForHost(host: string | null | undefined): { letter: string; color: string } {
  const name = (host ?? '?').replace(/^www\./i, '');
  let sum = 0;
  for (let i = 0; i < name.length; i++) sum = (sum + name.charCodeAt(i)) | 0;
  const color = LETTER_PALETTE[Math.abs(sum) % LETTER_PALETTE.length]!;
  const letter = (name[0] ?? '?').toUpperCase();
  return { letter, color };
}

/** 1:1 复刻 yabbistir 6 组柔和分类色点（永不用作整行填充） */
export const YAB_CATEGORY_COLORS_LIGHT = ['#566789', '#4c7d49', '#b15536', '#9a730f', '#7a4fa6', '#2c7d78'];
export const YAB_CATEGORY_COLORS_DARK = ['#93a3c2', '#9fca9c', '#e89c7e', '#e9c364', '#c6a3e8', '#7fd1cb'];

export function yabCategoryDotColor(raw: string | null | undefined, index: number, dark: boolean): string {
  if (raw && /^#[0-9a-f]{6}$/i.test(raw)) return raw;
  const palette = dark ? YAB_CATEGORY_COLORS_DARK : YAB_CATEGORY_COLORS_LIGHT;
  return palette[Math.abs(index) % palette.length]!;
}

const TYPE_COLOR_INDEX: Record<YabItemKind, number> = {
  image: 0,
  code: 4,
  text: 5,
  link: 1,
  files: 3,
  color: 2,
  otp: 1,
};

/** 为按类型展开的右侧分类列分配与自定义分类一致的莫兰迪色点 */
export function yabTypeDotColor(kind: YabItemKind, dark: boolean): string {
  const palette = dark ? YAB_CATEGORY_COLORS_DARK : YAB_CATEGORY_COLORS_LIGHT;
  return palette[TYPE_COLOR_INDEX[kind] % palette.length]!;
}

export type DayBucket = 'today' | 'yesterday' | 'thisWeek' | 'older';

export function dayBucket(tsMs: number, nowMs = Date.now()): DayBucket {
  const d = new Date(tsMs);
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (tsMs >= startOfToday) return 'today';
  const startOfYesterday = startOfToday - 86_400_000;
  if (tsMs >= startOfYesterday) return 'yesterday';
  if (nowMs - tsMs < 7 * 86_400_000) return 'thisWeek';
  void d;
  return 'older';
}

/** 短相对时间：2m / 1h / yesterday / 4d（对齐 yabbistir `ShortRelativeTime`） */
export function shortRelativeTime(tsMs: number, nowMs: number, isZh: boolean): string {
  const diff = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diff < 60) return isZh ? '刚刚' : 'now';
  const mins = Math.floor(diff / 60);
  if (mins < 60) return isZh ? `${mins}分` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24 && dayBucket(tsMs, nowMs) === 'today') return isZh ? `${hrs}时` : `${hrs}h`;
  if (dayBucket(tsMs, nowMs) === 'yesterday') return isZh ? '昨天' : 'yesterday';
  const days = Math.max(1, Math.floor(diff / 86_400));
  if (days < 365) return isZh ? `${days}天` : `${days}d`;
  const yrs = Math.floor(days / 365);
  return isZh ? `${yrs}年` : `${yrs}y`;
}

export function highlightMatches(text: string, query: string): { text: string; hit: boolean }[] {
  const q = query.trim();
  if (!q) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const out: { text: string; hit: boolean }[] = [];
  let pos = 0;
  while (pos < text.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx < 0) {
      out.push({ text: text.slice(pos), hit: false });
      break;
    }
    if (idx > pos) out.push({ text: text.slice(pos, idx), hit: false });
    out.push({ text: text.slice(idx, idx + needle.length), hit: true });
    pos = idx + needle.length;
  }
  return out;
}

// ───────────────────────── Shift 轻按检测（450ms） ─────────────────────────

/** 1:1 复刻 yabbistir `ShiftTapDetector`：单独按下并松开 Shift ≤ 450ms 且中间无其他按键 */
export class ShiftTapDetector {
  static readonly LIMIT_MS = 450;
  private pressedAt: number | null = null;
  private spoiled = false;

  onKeyDown(e: KeyboardEvent, now = performance.now()): void {
    if (e.key === 'Shift') {
      if (e.repeat) return;
      if (e.ctrlKey || e.altKey || e.metaKey) {
        this.spoiled = true;
        return;
      }
      if (this.pressedAt === null && !this.spoiled) {
        this.pressedAt = now;
      }
    } else {
      if (this.pressedAt !== null || e.shiftKey) this.spoiled = true;
    }
  }

  /** 返回 true 表示刚刚完成一次干净的裸 Shift 轻按 */
  onKeyUp(e: KeyboardEvent, now = performance.now()): boolean {
    if (e.key !== 'Shift') return false;
    const at = this.pressedAt;
    const spoiled = this.spoiled;
    this.pressedAt = null;
    this.spoiled = false;
    if (at === null || spoiled) return false;
    return now - at <= ShiftTapDetector.LIMIT_MS;
  }

  reset(): void {
    this.pressedAt = null;
    this.spoiled = false;
  }
}

// ───────────────────────── 转换与命令目录 ─────────────────────────

export type YabItemKind = 'text' | 'code' | 'color' | 'link' | 'image' | 'files' | 'otp';

export function classifyItem(item: ClipItem, fullText?: string | null): YabItemKind {
  if (item.type === 'image') return 'image';
  if (item.type === 'files') return 'files';
  if (item.type === 'otp') return 'otp';
  if (item.type === 'link') return 'link';
  const txt = (fullText ?? item.preview ?? '').trim();
  if (item.type === 'color' || (txt.length <= 40 && parseColor(txt) !== null)) return 'color';
  if (looksLikeCode(txt)) return 'code';
  return 'text';
}

export function detectTags(item: ClipItem, fullText?: string | null): string[] {
  const tags: string[] = [];
  if (item.type === 'otp') {
    tags.push('OTP');
    return tags;
  }
  const txt = (fullText ?? item.preview ?? '').trim();
  if (item.type === 'text' && txt.length >= 8 && txt.length <= 8000 && decodeBase64(txt) !== null) {
    tags.push('base64');
  }
  return tags;
}

export type YabTargetKind = 'explorer' | 'terminal' | 'browser' | 'editor' | 'other';

export type YabTransformSectionIcon = 'target' | 'builtin' | 'base64' | 'convert' | 'url' | 'json' | 'text' | 'dato';

export interface YabTransform {
  id: string;
  section: 'default' | 'target' | 'builtin' | 'base64' | 'convert' | 'url' | 'json' | 'text' | 'dato';
  sectionTitle: string;
  /** 分组标题左侧线性图标（default 置顶分组按原版规范为 null） */
  sectionIcon: YabTransformSectionIcon | null;
  title: string;
  hint: string;
  /** 输出文本（同步即可预览的变换直接有值；异步/动作类为 null） */
  outputText: string | null;
  /** 颜色转换时展示色块 */
  swatchHex?: string;
  /** 是否以正文字体显示预览（否则等宽代码体） */
  isPlain?: boolean;
  /** 是否支持 Ctrl+C 仅复制（文本输出默认支持；文件/图片转换也支持） */
  canCopy?: boolean;
  /** 特殊动作（非纯文本粘贴） */
  actionKind?:
    | 'pastePlain'
    | 'pasteAsFile'
    | 'imgJpeg'
    | 'imgPng'
    | 'imgHalf'
    | 'ocr'
    | 'translate'
    | 'pinImage'
    | 'open';
  /** 底部结果区富卡片（动作瓷砖图标 + 双行主副标题） */
  resultIcon?: 'file' | 'imageConvert' | 'ocr' | 'translate' | 'pin';
  resultTitle?: string;
  resultSubtitle?: string;
}

export interface YabCommandItem {
  id: string;
  title: string;
  extensionName: string;
  icon: 'hash' | 'clock';
  hint: string;
  hintIsMono?: boolean;
  keywords: string[];
  run: () => string;
}

export interface YabTransformLabels {
  sectionDefault: string;
  sectionTarget: string;
  sectionBuiltin: string;
  sectionBase64: string;
  sectionConvert: string;
  sectionUrl: string;
  sectionJson: string;
  sectionText: string;
  sectionDato: string;
  explorerPasteFile: string;
  explorerPasteFileHint: string;
  explorerDestHint: string;
  imgJpeg: string;
  imgPng: string;
  imgHalf: string;
  pastePlain: string;
  base64Decode: string;
  base64Encode: string;
  colorRgb: string;
  colorHsl: string;
  colorOklch: string;
  colorHex: string;
  colorSwiftUI: string;
  urlStripTracking: string;
  urlDecode: string;
  urlEncode: string;
  jsonPretty: string;
  jsonMinify: string;
  textUpper: string;
  textLower: string;
  textTrim: string;
  datoOcr: string;
  datoOcrHint: string;
  datoTranslate: string;
  datoTranslateHint: string;
  datoPin: string;
  datoPinHint: string;
  cmdUuid4: string;
  cmdUuid7: string;
  cmdTimestamp: string;
  cmdIsoTime: string;
}

const DEFAULT_TRANSFORM_STORAGE_KEY = 'dato.yab.shiftDefaults.v1';

export function loadDefaultTransforms(): Record<string, string> {
  try {
    const raw = localStorage.getItem(DEFAULT_TRANSFORM_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function saveDefaultTransform(kind: YabItemKind, transformId: string | null): Record<string, string> {
  const next = { ...loadDefaultTransforms() };
  if (transformId) next[kind] = transformId;
  else delete next[kind];
  try {
    localStorage.setItem(DEFAULT_TRANSFORM_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
  return next;
}

const oneLine = (s: string, max = 64) => {
  const compact = s.replace(/\s+/g, ' ').trim();
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
};

/** 为当前选中项构造全部可用转换列表（含目标应用上下文分组 + 用户设定的 ⇧↵ 默认项置顶） */
export function buildTransformsForItem(
  item: ClipItem,
  fullText: string | null | undefined,
  labels: YabTransformLabels,
  defaultId?: string | null,
  targetKind?: YabTargetKind | null,
): YabTransform[] {
  const kind = classifyItem(item, fullText);
  const raw = fullText ?? item.preview ?? '';
  const trimmed = raw.trim();
  const list: YabTransform[] = [];

  // 0. 目标应用上下文感知：当呼出前前台是文件资源管理器时，置顶「发送到资源管理器」分组（1:1 复刻 To Finder）
  if (
    targetKind === 'explorer' &&
    (kind === 'image' || kind === 'link' || kind === 'text' || kind === 'code' || kind === 'color')
  ) {
    list.push({
      id: 'target.pasteAsFile',
      section: 'target',
      sectionTitle: labels.sectionTarget,
      sectionIcon: 'target',
      title: labels.explorerPasteFile,
      hint: labels.explorerPasteFileHint,
      outputText: null,
      isPlain: true,
      canCopy: true,
      actionKind: 'pasteAsFile',
      resultIcon: 'file',
      resultTitle: labels.explorerPasteFile,
      resultSubtitle: labels.explorerDestHint,
    });
  }

  // 1. 富文本 → 粘贴为纯文本
  if (item.hasHtml && raw) {
    list.push({
      id: 'builtin.pastePlain',
      section: 'builtin',
      sectionTitle: labels.sectionBuiltin,
      sectionIcon: 'builtin',
      title: labels.pastePlain,
      hint: oneLine(raw),
      outputText: raw,
      isPlain: true,
      actionKind: 'pastePlain',
    });
  }

  // 2. 颜色转换 / 图片格式与缩放转换
  if (kind === 'image') {
    const dim = item.width && item.height ? `${item.width}×${item.height}` : null;
    const halfDim =
      item.width && item.height
        ? `${Math.max(1, Math.floor(item.width / 2))}×${Math.max(1, Math.floor(item.height / 2))}`
        : '50%';
    const destSub = (fmt: string) =>
      targetKind === 'explorer' ? `${fmt} · ${labels.explorerDestHint}` : fmt;

    list.push({
      id: 'convert.imgJpeg',
      section: 'convert',
      sectionTitle: labels.sectionConvert,
      sectionIcon: 'convert',
      title: labels.imgJpeg,
      hint: dim ? `JPG · ${dim}` : 'JPG',
      outputText: null,
      isPlain: true,
      canCopy: true,
      actionKind: 'imgJpeg',
      resultIcon: 'imageConvert',
      resultTitle: labels.imgJpeg,
      resultSubtitle: destSub(dim ? `JPG · ${dim}` : 'JPG'),
    });
    list.push({
      id: 'convert.imgPng',
      section: 'convert',
      sectionTitle: labels.sectionConvert,
      sectionIcon: 'convert',
      title: labels.imgPng,
      hint: dim ? `PNG · ${dim}` : 'PNG',
      outputText: null,
      isPlain: true,
      canCopy: true,
      actionKind: 'imgPng',
      resultIcon: 'imageConvert',
      resultTitle: labels.imgPng,
      resultSubtitle: destSub(dim ? `PNG · ${dim}` : 'PNG'),
    });
    list.push({
      id: 'convert.imgHalf',
      section: 'convert',
      sectionTitle: labels.sectionConvert,
      sectionIcon: 'convert',
      title: labels.imgHalf,
      hint: `PNG · ${halfDim}`,
      outputText: null,
      isPlain: true,
      canCopy: true,
      actionKind: 'imgHalf',
      resultIcon: 'imageConvert',
      resultTitle: labels.imgHalf,
      resultSubtitle: destSub(`PNG · ${halfDim}`),
    });
  } else if (kind === 'color') {
    const rgba = parseColor(trimmed);
    if (rgba) {
      const hex = formatHex(rgba);
      const variants: [string, string, string][] = [
        ['convert.rgb', labels.colorRgb, formatRgb(rgba)],
        ['convert.hsl', labels.colorHsl, formatHsl(rgba)],
        ['convert.oklch', labels.colorOklch, formatOklch(rgba)],
        ['convert.hex', labels.colorHex, hex],
        ['convert.swiftui', labels.colorSwiftUI, formatSwiftUI(rgba)],
      ];
      for (const [id, title, out] of variants) {
        if (out.toLowerCase() !== trimmed.toLowerCase()) {
          list.push({
            id,
            section: 'convert',
            sectionTitle: labels.sectionConvert,
            sectionIcon: 'convert',
            title,
            hint: out,
            outputText: out,
            swatchHex: hex,
          });
        }
      }
    }
  }

  // 3. 链接清理与编解码
  if (kind === 'link' && trimmed) {
    const clean = stripTrackingParams(trimmed);
    if (clean) {
      list.push({
        id: 'url.strip',
        section: 'url',
        sectionTitle: labels.sectionUrl,
        sectionIcon: 'url',
        title: labels.urlStripTracking,
        hint: oneLine(clean),
        outputText: clean,
      });
    }
    const dec = safeUrlDecode(trimmed);
    if (dec) {
      list.push({
        id: 'url.decode',
        section: 'url',
        sectionTitle: labels.sectionUrl,
        sectionIcon: 'url',
        title: labels.urlDecode,
        hint: oneLine(dec),
        outputText: dec,
      });
    }
    list.push({
      id: 'url.encode',
      section: 'url',
      sectionTitle: labels.sectionUrl,
      sectionIcon: 'url',
      title: labels.urlEncode,
      hint: oneLine(encodeURIComponent(trimmed)),
      outputText: encodeURIComponent(trimmed),
    });
  }

  // 4. JSON 格式化 / 压缩
  if ((kind === 'code' || kind === 'text') && trimmed) {
    const pretty = formatJsonPretty(trimmed);
    if (pretty && pretty !== trimmed) {
      list.push({
        id: 'json.pretty',
        section: 'json',
        sectionTitle: labels.sectionJson,
        sectionIcon: 'json',
        title: labels.jsonPretty,
        hint: oneLine(pretty),
        outputText: pretty,
      });
    }
    const min = formatJsonMinify(trimmed);
    if (min) {
      list.push({
        id: 'json.minify',
        section: 'json',
        sectionTitle: labels.sectionJson,
        sectionIcon: 'json',
        title: labels.jsonMinify,
        hint: oneLine(min),
        outputText: min,
      });
    }
  }

  // 5. Base64（解码仅在有效 Base64 时出现；编码适用于文本/代码/链接）
  if ((kind === 'text' || kind === 'code' || kind === 'link') && trimmed) {
    const decoded = decodeBase64(trimmed);
    if (decoded !== null) {
      list.push({
        id: 'base64.decode',
        section: 'base64',
        sectionTitle: labels.sectionBase64,
        sectionIcon: 'base64',
        title: labels.base64Decode,
        hint: oneLine(decoded),
        outputText: decoded,
      });
    }
    const encoded = encodeBase64(raw);
    list.push({
      id: 'base64.encode',
      section: 'base64',
      sectionTitle: labels.sectionBase64,
      sectionIcon: 'base64',
      title: labels.base64Encode,
      hint: oneLine(encoded),
      outputText: encoded,
    });
  }

  // 6. 文本快速变换（大小写 / 清理首尾空白）
  if ((kind === 'text' || kind === 'code') && raw) {
    if (raw !== trimmed && trimmed.length > 0) {
      list.push({
        id: 'text.trim',
        section: 'text',
        sectionTitle: labels.sectionText,
        sectionIcon: 'text',
        title: labels.textTrim,
        hint: oneLine(trimmed),
        outputText: trimmed,
        isPlain: true,
      });
    }
    const upper = raw.toUpperCase();
    if (upper !== raw) {
      list.push({
        id: 'text.upper',
        section: 'text',
        sectionTitle: labels.sectionText,
        sectionIcon: 'text',
        title: labels.textUpper,
        hint: oneLine(upper),
        outputText: upper,
        isPlain: kind === 'text',
      });
    }
    const lower = raw.toLowerCase();
    if (lower !== raw) {
      list.push({
        id: 'text.lower',
        section: 'text',
        sectionTitle: labels.sectionText,
        sectionIcon: 'text',
        title: labels.textLower,
        hint: oneLine(lower),
        outputText: lower,
        isPlain: kind === 'text',
      });
    }
  }

  // 7. DATO-OCR 原生超能力（OCR / 翻译 / 贴图）
  if (kind === 'image') {
    const dim = item.width && item.height ? `${item.width}×${item.height}` : null;
    list.push({
      id: 'dato.ocr',
      section: 'dato',
      sectionTitle: labels.sectionDato,
      sectionIcon: 'dato',
      title: labels.datoOcr,
      hint: labels.datoOcrHint,
      outputText: null,
      isPlain: true,
      actionKind: 'ocr',
      resultIcon: 'ocr',
      resultTitle: labels.datoOcr,
      resultSubtitle: dim ? `${dim} · ${labels.datoOcrHint}` : labels.datoOcrHint,
    });
    list.push({
      id: 'dato.pin',
      section: 'dato',
      sectionTitle: labels.sectionDato,
      sectionIcon: 'dato',
      title: labels.datoPin,
      hint: labels.datoPinHint,
      outputText: null,
      isPlain: true,
      actionKind: 'pinImage',
      resultIcon: 'pin',
      resultTitle: labels.datoPin,
      resultSubtitle: dim ? `${dim} · ${labels.datoPinHint}` : labels.datoPinHint,
    });
  } else if ((kind === 'text' || kind === 'code') && trimmed) {
    list.push({
      id: 'dato.translate',
      section: 'dato',
      sectionTitle: labels.sectionDato,
      sectionIcon: 'dato',
      title: labels.datoTranslate,
      hint: labels.datoTranslateHint,
      outputText: null,
      isPlain: true,
      actionKind: 'translate',
      resultIcon: 'translate',
      resultTitle: labels.datoTranslate,
      resultSubtitle: labels.datoTranslateHint,
    });
  }

  // 如果用户为该类型设置了 ⇧↵ 默认项，把它置顶到「默认」分组（1:1 对齐 yabbistir，默认分组无图标）
  if (defaultId) {
    const idx = list.findIndex((t) => t.id === defaultId);
    if (idx >= 0) {
      const [picked] = list.splice(idx, 1);
      list.unshift({ ...picked!, section: 'default', sectionTitle: labels.sectionDefault, sectionIcon: null });
    }
  }

  return list;
}

/** 搜索时匹配内置生成器命令（输入 uuid / v4 / v7 / time / timestamp 时浮现在顶部「命令」分节） */
export function matchGeneratorCommands(query: string, labels: YabTransformLabels): YabCommandItem[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  const sampleV4 = uuidV4();
  const sampleV7 = uuidV7();
  const sampleUnix = String(Math.floor(Date.now() / 1000));
  const sampleIso = new Date().toISOString();
  const all: YabCommandItem[] = [
    {
      id: 'cmd.uuid.v4',
      title: labels.cmdUuid4,
      extensionName: 'UUID',
      icon: 'hash',
      hint: sampleV4,
      hintIsMono: true,
      keywords: ['uuid', 'guid', 'v4', 'uuid4', 'random'],
      run: () => sampleV4,
    },
    {
      id: 'cmd.uuid.v7',
      title: labels.cmdUuid7,
      extensionName: 'UUID',
      icon: 'hash',
      hint: sampleV7,
      hintIsMono: true,
      keywords: ['uuid', 'guid', 'v7', 'uuid7', 'time'],
      run: () => sampleV7,
    },
    {
      id: 'cmd.time.unix',
      title: labels.cmdTimestamp,
      extensionName: 'Time',
      icon: 'clock',
      hint: sampleUnix,
      hintIsMono: true,
      keywords: ['timestamp', 'unix', 'epoch', 'time', '时间戳'],
      run: () => sampleUnix,
    },
    {
      id: 'cmd.time.iso',
      title: labels.cmdIsoTime,
      extensionName: 'Time',
      icon: 'clock',
      hint: sampleIso,
      hintIsMono: true,
      keywords: ['iso', 'date', 'now', 'time', '日期', '时间'],
      run: () => sampleIso,
    },
  ];
  return all.filter(
    (c) =>
      c.title.toLowerCase().includes(q) ||
      c.keywords.some((k) => k.includes(q) || q.includes(k)),
  );
}
