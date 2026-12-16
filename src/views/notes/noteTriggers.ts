import { parseInlineTodoSegments } from './noteMarkdown';
// 边缘便签行内 `@` 自然语言解析、幽灵联想补全与活字格式化引擎。
//
// 语法约定（基于常识、定点与倒计时明确区分）：
// - 倒计时（原位滚动数字 + 细墨退行线）：
//   `@15min` / `@15m` / `@15分钟` / `@1h` / `@1.5h` / `@90s` / `@半小时`
//   `@到13点` / `@到13点半` / `@到13:30` / `@到下午3点` / `@到明天9点` / `@到下班`
// - 番茄倒计时（同倒计时活字，带番茄节律）：
//   `@番茄` / `@番茄 25min` / `@番茄 45min` / `@pom`
// - 定点时间（保留原字锚点 + 1px 淡点划线 + 临期铅笔旁注）：
//   `@15点` / `@15点半` / `@15:30` / `@下午3点` / `@今晚8点` / `@明天 09:00` / `@下班`
// - 软件上下文触发（保留原字 + 下次打开该软件时轻弹提醒）：
//   `@微信` / `@VS Code` / `@Edge`（支持缩写 `@wx` / `@vsc` / `@qwx` / `@fs` 等）

import type { KnownAppEntry, NoteTriggerKind, NoteTriggerSpec } from '@/lib/types';

export interface ParsedInlineTrigger {
  rawToken: string;
  kind: NoteTriggerKind;
  /** 触发时间戳（UTC ms）；`app` 类型为 null */
  fireAtMs: number | null;
  /** 倒计时总时长（ms）；`clock` 与 `app` 为 null */
  durationMs: number | null;
  /** `app` 类型的规范化应用 key */
  appKey: string | null;
  /** `app` 类型的友好显示名 */
  appLabel: string | null;
  /** 简短自然语言说明（用于幽灵联想尾注，如 `倒计时 1:24:00` / `今天 15:00` / `下次打开时`） */
  hint: string;
}

export interface GhostSuggestion {
  /** 完整词条（含 `@`，如 `@15min`、`@到13点`、`@番茄 25min`、`@微信`） */
  fullToken: string;
  /** 紧跟光标后显示的半透明幽灵后缀（如用户输入 `@15` -> 后缀为 `min`） */
  ghostSuffix: string;
  /** 若替换整个 `@...` 片段（如 `@wx` -> `@微信` 或 `@15` -> `@到15点`）时需替换前缀 */
  replaceWholeFragment: boolean;
  /** 幽灵后缀后方更浅一度的中文语义确认（如 `· 倒计时` / `· 今天 15:00` / `· 下次打开时`） */
  hint: string;
  kind: NoteTriggerKind;
}

export interface TokenSpan {
  start: number;
  end: number;
  parsed: ParsedInlineTrigger;
}

function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

function formatHHMM(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 格式化倒计时活字：`< 1h` 显示 `14:59`，`>= 1h` 显示 `1:23:59`（等宽 tabular-nums）。 */
export function formatCountdownDigits(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}:${pad2(m)}:${pad2(s)}`;
  }
  return `${pad2(m)}:${pad2(s)}`;
}

/** 定点时间的临期铅笔旁注：距到期 > 60 分钟返回空串，<= 60 分钟返回 `14分后` / `45s` / `现在`。 */
export function formatClockMarginalia(fireAtMs: number, nowMs: number): string {
  const diff = fireAtMs - nowMs;
  if (diff <= 0) return formatOverdueElapsed(fireAtMs, nowMs);
  if (diff < 60_000) return `${Math.max(1, Math.ceil(diff / 1000))}s`;
  if (diff <= 60 * 60_000) return `${Math.ceil(diff / 60_000)}分后`;
  return '';
}

/** 提醒触发后若尚未打勾完成，柔和流动展示已过去多久（`现在` → `已过 3分` → `已过 1小时12分`）。 */
export function formatOverdueElapsed(referenceMs: number, nowMs: number): string {
  const elapsed = nowMs - referenceMs;
  if (elapsed < 45_000) return '现在';
  if (elapsed < 60_000) return '已过 1分';
  if (elapsed < 3_600_000) {
    return `已过 ${Math.floor(elapsed / 60_000)}分`;
  }
  if (elapsed < 24 * 3_600_000) {
    const h = Math.floor(elapsed / 3_600_000);
    const m = Math.floor((elapsed % 3_600_000) / 60_000);
    return m > 0 ? `已过 ${h}小时${m}分` : `已过 ${h}小时`;
  }
  return `已过 ${Math.floor(elapsed / (24 * 3_600_000))}天`;
}

/** 根据钟点（hour, minute, 可选天数偏移）解析未来最近一次触发时刻。 */
function resolveClockMs(
  nowMs: number,
  hour: number,
  minute: number,
  dayOffset?: number,
): { fireAtMs: number; isTomorrow: boolean } | null {
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  const target = new Date(nowMs);
  target.setSeconds(0, 0);
  if (typeof dayOffset === 'number') {
    target.setDate(target.getDate() + dayOffset);
  }
  target.setHours(hour, minute, 0, 0);
  if (typeof dayOffset !== 'number' && target.getTime() <= nowMs + 15_000) {
    target.setDate(target.getDate() + 1);
  }
  const nowDate = new Date(nowMs);
  const isTomorrow =
    target.getFullYear() !== nowDate.getFullYear() ||
    target.getMonth() !== nowDate.getMonth() ||
    target.getDate() !== nowDate.getDate();
  return { fireAtMs: target.getTime(), isTomorrow };
}

/** 解析中文/数字钟点表达：`13点` / `13点半` / `13点20` / `13:30` / `下午3点` / `明天9点` / `今晚8点` / `下班`。 */
function parseClockExpression(
  expr: string,
  nowMs: number,
): { fireAtMs: number; isTomorrow: boolean } | null {
  const s = expr.trim().replace(/：/g, ':');
  if (!s) return null;

  if (s === '下班') {
    return resolveClockMs(nowMs, 18, 0);
  }
  if (s === '午休' || s === '中午') {
    return resolveClockMs(nowMs, 12, 0);
  }

  let rest = s;
  let dayOffset: number | undefined;
  let period: 'am' | 'pm' | 'evening' | null = null;

  if (rest.startsWith('明天')) {
    dayOffset = 1;
    rest = rest.slice(2).trim();
  } else if (rest.startsWith('后天')) {
    dayOffset = 2;
    rest = rest.slice(2).trim();
  } else if (rest.startsWith('今晚')) {
    dayOffset = 0;
    period = 'evening';
    rest = rest.slice(2).trim();
  } else if (rest.startsWith('今天')) {
    dayOffset = 0;
    rest = rest.slice(2).trim();
  }

  if (rest.startsWith('下午') || rest.startsWith('傍晚')) {
    period = 'pm';
    rest = rest.slice(2).trim();
  } else if (rest.startsWith('晚上')) {
    period = 'evening';
    rest = rest.slice(2).trim();
  } else if (rest.startsWith('上午') || rest.startsWith('早上') || rest.startsWith('明早')) {
    if (rest.startsWith('明早')) dayOffset = 1;
    period = 'am';
    rest = rest.slice(2).trim();
  }

  if (!rest) {
    if (dayOffset === 1) return resolveClockMs(nowMs, 9, 0, 1);
    if (period === 'evening') return resolveClockMs(nowMs, 20, 0, dayOffset);
    if (period === 'pm') return resolveClockMs(nowMs, 14, 0, dayOffset);
    return null;
  }

  let hour = -1;
  let minute = 0;

  // HH:MM
  const colon = rest.match(/^(\d{1,2}):(\d{2})$/);
  if (colon) {
    hour = Number(colon[1]);
    minute = Number(colon[2]);
  } else {
    // 13点 / 13点半 / 13点20 / 13点20分
    const dian = rest.match(/^(\d{1,2})(?:点|时)(?:(半)|(\d{1,2})分?)?$/);
    if (dian) {
      hour = Number(dian[1]);
      if (dian[2] === '半') minute = 30;
      else if (dian[3]) minute = Number(dian[3]);
    } else {
      return null;
    }
  }

  if (period === 'pm' && hour >= 1 && hour <= 11) {
    hour += 12;
  } else if (period === 'evening' && hour >= 1 && hour <= 11) {
    hour += 12;
  }
  if (hour === 24 && minute === 0) {
    hour = 0;
    dayOffset = (dayOffset ?? 0) + 1;
  }

  return resolveClockMs(nowMs, hour, minute, dayOffset);
}

/** 解析纯时长表达：`15min` / `15m` / `15分钟` / `1h` / `1.5h` / `90s` / `半小时`。 */
function parseDurationMs(expr: string): number | null {
  const s = expr.trim().toLowerCase();
  if (!s) return null;
  if (s === '半小时' || s === '半个小时') return 30 * 60_000;
  if (s === '一刻钟') return 15 * 60_000;

  // 组合格式如 1h30m / 1小时30分
  const combo = s.match(/^(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|小时)\s*(\d+)\s*(?:m|min|mins|分|分钟)?$/);
  if (combo) {
    const h = Number(combo[1]);
    const m = Number(combo[2]);
    const ms = Math.round((h * 60 + m) * 60_000);
    return ms >= 5_000 && ms <= 48 * 3_600_000 ? ms : null;
  }

  const single = s.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|秒|m|min|mins|分|分钟|h|hr|hrs|小时)$/);
  if (!single) return null;
  const val = Number(single[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = single[2]!;
  let ms = 0;
  if (unit === 's' || unit === 'sec' || unit === 'secs' || unit === '秒') {
    ms = Math.round(val * 1_000);
  } else if (unit === 'm' || unit === 'min' || unit === 'mins' || unit === '分' || unit === '分钟') {
    ms = Math.round(val * 60_000);
  } else {
    ms = Math.round(val * 3_600_000);
  }
  return ms >= 5_000 && ms <= 48 * 3_600_000 ? ms : null;
}

/** 精确匹配已记忆的应用（按显示名或规范化 key）。 */
function matchExactKnownApp(expr: string, knownApps: KnownAppEntry[]): KnownAppEntry | null {
  const q = expr.trim().toLowerCase();
  if (!q) return null;
  for (const app of knownApps) {
    if (app.displayName.toLowerCase() === q || app.appKey.toLowerCase() === q) {
      return app;
    }
  }
  return null;
}

/** 解析单个完整 `@...` 词条。 */
export function parseInlineTriggerToken(
  rawWithAt: string,
  knownApps: KnownAppEntry[],
  nowMs = Date.now(),
): ParsedInlineTrigger | null {
  if (!rawWithAt.startsWith('@')) return null;
  const body = rawWithAt.slice(1).trim();
  if (!body) return null;

  // 1) `@到...` → 目标时间倒计时（如 `@到13点`、`@到13:30`、`@到下班`）
  if (body.startsWith('到') && body.length >= 2) {
    const targetExpr = body.slice(1).trim();
    const resolved = parseClockExpression(targetExpr, nowMs);
    if (resolved) {
      const dur = Math.max(10_000, resolved.fireAtMs - nowMs);
      const dayTag = resolved.isTomorrow ? `明天 ${formatHHMM(resolved.fireAtMs)} · ` : '';
      return {
        rawToken: rawWithAt,
        kind: 'countdown',
        fireAtMs: resolved.fireAtMs,
        durationMs: dur,
        appKey: null,
        appLabel: null,
        hint: `${dayTag}倒计时 ${formatCountdownDigits(dur)}`,
      };
    }
  }

  // 2) `@番茄` / `@番茄 25min` / `@pom 25m` → 番茄倒计时
  const pomMatch = body.match(/^(?:番茄|pomodoro|pom)(?:\s+(.+)|(\d+.*))?$/i);
  if (pomMatch) {
    const durPart = (pomMatch[1] ?? pomMatch[2] ?? '').trim();
    const durMs = durPart ? parseDurationMs(durPart) : 25 * 60_000;
    if (durMs) {
      return {
        rawToken: rawWithAt,
        kind: 'pomodoro',
        fireAtMs: nowMs + durMs,
        durationMs: durMs,
        appKey: null,
        appLabel: null,
        hint: `番茄 · ${formatHHMM(nowMs + durMs)}`,
      };
    }
  }

  // 3) 纯时长倒计时（`@15min`、`@15m`、`@1h`、`@15分钟`、`@半小时`、`@90s`）
  const durMs = parseDurationMs(body);
  if (durMs) {
    return {
      rawToken: rawWithAt,
      kind: 'countdown',
      fireAtMs: nowMs + durMs,
      durationMs: durMs,
      appKey: null,
      appLabel: null,
      hint: `倒计时 · ${formatHHMM(nowMs + durMs)}`,
    };
  }

  // 4) 定点时间（`@15点`、`@15点半`、`@15:30`、`@明天 09:00`、`@今晚 20:00`、`@下午3点`）
  const clock = parseClockExpression(body, nowMs);
  if (clock) {
    const dayPrefix = clock.isTomorrow ? '明天 ' : '今天 ';
    return {
      rawToken: rawWithAt,
      kind: 'clock',
      fireAtMs: clock.fireAtMs,
      durationMs: null,
      appKey: null,
      appLabel: null,
      hint: `${dayPrefix}${formatHHMM(clock.fireAtMs)}`,
    };
  }

  // 5) 软件触发（`@微信`、`@VS Code`、`@Edge`）
  const app = matchExactKnownApp(body, knownApps);
  if (app) {
    return {
      rawToken: rawWithAt,
      kind: 'app',
      fireAtMs: null,
      durationMs: null,
      appKey: app.appKey,
      appLabel: app.displayName,
      hint: '下次打开时',
    };
  }

  return null;
}

/**
 * 扫描单行纯文本里的全部合法 `@...` 触发词条（按最长匹配优先，支持带空格的 `@番茄 25min` / `@明天 09:00` / `@VS Code`）。
 */
export function findInlineTriggerSpans(
  lineText: string,
  knownApps: KnownAppEntry[],
  nowMs = Date.now(),
): TokenSpan[] {
  const spans: TokenSpan[] = [];
  let i = 0;
  while (i < lineText.length) {
    const at = lineText.indexOf('@', i);
    if (at < 0) break;
    // 跳过邮箱地址（前面紧挨字母/数字/下划线/点时不视为触发器）
    if (at > 0 && /[A-Za-z0-9._-]/.test(lineText[at - 1]!)) {
      i = at + 1;
      continue;
    }

    const rest = lineText.slice(at);
    const matched = matchLongestTokenAtStart(rest, knownApps, nowMs);
    if (matched) {
      spans.push({
        start: at,
        end: at + matched.rawToken.length,
        parsed: matched,
      });
      i = at + matched.rawToken.length;
    } else {
      i = at + 1;
    }
  }
  return spans;
}

function matchLongestTokenAtStart(
  rest: string,
  knownApps: KnownAppEntry[],
  nowMs: number,
): ParsedInlineTrigger | null {
  if (!rest.startsWith('@')) return null;

  // 先尝试已知应用（因为应用名可能带空格如 `@VS Code`、`@IntelliJ IDEA`），按长度降序优先
  const sortedApps = [...knownApps].sort((a, b) => b.displayName.length - a.displayName.length);
  for (const app of sortedApps) {
    const candidate = `@${app.displayName}`;
    if (rest.slice(0, candidate.length).toLowerCase() === candidate.toLowerCase()) {
      const nextCh = rest[candidate.length];
      if (!nextCh || /[\s,，。.;；!！?？)）\]】]/.test(nextCh)) {
        return {
          rawToken: rest.slice(0, candidate.length),
          kind: 'app',
          fireAtMs: null,
          durationMs: null,
          appKey: app.appKey,
          appLabel: app.displayName,
          hint: '下次打开时',
        };
      }
    }
  }

  // 再尝试可能带 1 个空格的时间/番茄模式（如 `@番茄 25min`、`@明天 09:00`、`@到明天 09:00`、`@今晚 20:00`）
  const twoWord = rest.match(
    /^@(?:(?:番茄|pomodoro|pom)\s+\d+(?:\.\d+)?(?:s|sec|秒|m|min|分|分钟|h|hr|小时)|(?:到)?(?:今天|明天|后天|今晚|明早|上午|下午|晚上|傍晚)\s+\d{1,2}(?::\d{2}|[点时](?:半|\d{1,2}分?)?))/i,
  );
  if (twoWord) {
    const parsed = parseInlineTriggerToken(twoWord[0], knownApps, nowMs);
    if (parsed) return parsed;
  }

  // 单段词条（到空白或标点停止）
  const oneWord = rest.match(/^@[^\s,，。.;；!！?？)）\]】]+/);
  if (oneWord) {
    const parsed = parseInlineTriggerToken(oneWord[0], knownApps, nowMs);
    if (parsed) return parsed;
  }

  return null;
}

const TODO_DONE_RE = /^\s*(?:[-*+]\s+)?\[[xX\u2713\u2714]\]/;
const LINE_PREFIX_RE = /^\s*(?:[-*+]\s+\[[ xX]\]\s*|[-*+]\s+|#{1,3}\s+)/;

/** 从完整便签 Markdown 中抽取全部需要同步到 Rust 调度器的触发器（已勾选 `[x]` 的行自动排除）。 */
export function extractNoteTriggerSpecs(
  markdown: string,
  knownApps: KnownAppEntry[],
  nowMs = Date.now(),
): NoteTriggerSpec[] {
  const specs: NoteTriggerSpec[] = [];
  const occurrence = new Map<string, number>();

  for (const rawLine of markdown.split(/\r?\n/)) {
    const spans = findInlineTriggerSpans(rawLine, knownApps, nowMs);
    if (spans.length === 0) continue;

    const inlineTasks = parseInlineTodoSegments(rawLine).filter((part) => part.kind === 'todo').reverse();
    const cleanLine = rawLine.replace(LINE_PREFIX_RE, '').trim();
    for (let sIdx = 0; sIdx < spans.length; sIdx += 1) {
      const span = spans[sIdx]!;
      const nextSpan = spans[sIdx + 1];
      const p = span.parsed;
      const baseKey = `${p.kind}:${p.rawToken.toLowerCase()}`;
      const idx = occurrence.get(baseKey) ?? 0;
      occurrence.set(baseKey, idx + 1);
      // Completed tasks still reserve their occurrence so later timers retain their identity.
      const owner = inlineTasks.find((task) => task.bracketPos < span.start);
      if (TODO_DONE_RE.test(rawLine) || owner?.done) continue;

      // 优先联动时间块紧随其后的事项文字（如 `haji但，@12点30 吃饭` → `吃饭`），并清洗 Markdown 修饰符
      const stripMd = (s: string) =>
        s
          .replace(/<\/?u>/gi, '')
          .replace(/\*\*(.+?)\*\*/g, '$1')
          .replace(/__(.+?)__/g, '$1')
          .replace(/~~(.+?)~~/g, '$1')
          .replace(/\*([^*\n]+)\*/g, '$1')
          .replace(/`([^`]+)`/g, '$1')
          .replace(/\s+/g, ' ')
          .trim();
      const afterSlice = rawLine.slice(span.end, nextSpan ? nextSpan.start : rawLine.length);
      const trailingTask = stripMd(afterSlice.replace(/^[\s,，:：;；—-]+/, ''));
      const fallbackText = stripMd(cleanLine.replace(p.rawToken, ''));
      const preview = trailingTask || fallbackText || stripMd(cleanLine);

      specs.push({
        tokenKey: `${baseKey}#${idx}`,
        rawToken: p.rawToken,
        linePreview: preview,
        kind: p.kind,
        fireAtMs: p.fireAtMs,
        durationMs: p.durationMs,
        appKey: p.appKey,
        appLabel: p.appLabel,
      });
    }
  }

  return specs;
}

// ───────────────────────── 幽灵联想补全（Tab 切换、Enter 落墨） ─────────────────────────

function makeSuggestion(
  typedWithAt: string,
  fullToken: string,
  kind: NoteTriggerKind,
  hint: string,
): GhostSuggestion {
  const lowerTyped = typedWithAt.toLowerCase();
  const lowerFull = fullToken.toLowerCase();
  if (lowerFull.startsWith(lowerTyped)) {
    return {
      fullToken,
      ghostSuffix: fullToken.slice(typedWithAt.length),
      replaceWholeFragment: false,
      hint,
      kind,
    };
  }
  return {
    fullToken,
    ghostSuffix: fullToken,
    replaceWholeFragment: true,
    hint,
    kind,
  };
}

function matchAppsByQuery(q: string, knownApps: KnownAppEntry[], limit = 4): KnownAppEntry[] {
  const lower = q.trim().toLowerCase();
  if (!lower) return knownApps.slice(0, limit);

  const scored: { app: KnownAppEntry; score: number }[] = [];
  for (const app of knownApps) {
    const nameL = app.displayName.toLowerCase();
    const keyL = app.appKey.toLowerCase();
    const aliases = app.aliases
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);

    let score = 0;
    if (nameL === lower || keyL === lower || aliases.includes(lower)) score = 100;
    else if (nameL.startsWith(lower)) score = 90;
    else if (aliases.some((a) => a.startsWith(lower))) score = 85;
    else if (keyL.startsWith(lower)) score = 80;
    else if (nameL.includes(lower) || aliases.some((a) => a.includes(lower))) score = 60;

    if (score > 0) scored.push({ app, score });
  }
  scored.sort((a, b) => b.score - a.score || b.app.lastSeenAt - a.app.lastSeenAt);
  return scored.slice(0, limit).map((x) => x.app);
}

/**
 * 给定光标前刚输入的 `@...` 片段（包含 `@`），返回按常识排序的幽灵联想列表：
 * - 第一条直接作为半透明幽灵文字显示在光标后；
 * - 按 `Tab`（或 `↑`/`↓`）在候选间原位循环切换；
 * - 按 `Enter` 落墨确认。
 */
export function getGhostSuggestions(
  typedWithAt: string,
  knownApps: KnownAppEntry[],
  nowMs = Date.now(),
): GhostSuggestion[] {
  if (!typedWithAt.startsWith('@')) return [];
  const q = typedWithAt.slice(1);
  const qLower = q.toLowerCase();
  const out: GhostSuggestion[] = [];
  const seen = new Set<string>();

  const pushToken = (fullToken: string, overrideHint?: string) => {
    const k = fullToken.toLowerCase();
    if (seen.has(k)) return;
    const parsed = parseInlineTriggerToken(fullToken, knownApps, nowMs);
    if (!parsed) return;
    seen.add(k);
    out.push(makeSuggestion(typedWithAt, fullToken, parsed.kind, overrideHint ?? parsed.hint));
  };

  const now = new Date(nowMs);
  const nextHour = (now.getHours() + 1) % 24;
  const nextHour2 = (now.getHours() + 2) % 24;

  // 1) 刚敲下 `@`：给出最高频常识项 + 最近使用的 2 个软件
  if (q === '') {
    pushToken('@15min');
    pushToken('@番茄 25min');
    pushToken(`@到${nextHour}点`);
    pushToken('@30min');
    pushToken('@1h');
    for (const app of knownApps.slice(0, 2)) {
      pushToken(`@${app.displayName}`);
    }
    return out;
  }

  // 2) `@到...` → 倒计时至某时刻（支持 `@到`、`@到13`、`@到13点`、`@到13:`、`@到下`）
  if (q.startsWith('到')) {
    const sub = q.slice(1);
    if (sub === '') {
      pushToken(`@到${nextHour}点`);
      pushToken(`@到${nextHour2}点`);
      pushToken('@到18点');
      pushToken('@到下班');
      return out;
    }
    const bareNum = sub.match(/^(\d{1,2})$/);
    if (bareNum) {
      const h = Number(bareNum[1]);
      if (h >= 0 && h <= 23) {
        pushToken(`@到${h}点`);
        pushToken(`@到${h}点半`);
        pushToken(`@到${pad2(h)}:30`);
      }
      return out;
    }
    const dianDone = sub.match(/^(\d{1,2})点$/);
    if (dianDone) {
      const h = Number(dianDone[1]);
      if (h >= 0 && h <= 23) {
        pushToken(`@到${h}点`);
        pushToken(`@到${h}点半`);
      }
      return out;
    }
    const colonPartial = sub.match(/^(\d{1,2})[:：](\d?)$/);
    if (colonPartial) {
      const h = Number(colonPartial[1]);
      if (h >= 0 && h <= 23) {
        if (colonPartial[2] === '') {
          pushToken(`@到${h}:00`);
          pushToken(`@到${h}:30`);
        } else {
          pushToken(`@到${h}:${colonPartial[2]}0`);
        }
      }
      return out;
    }
    if ('下班'.startsWith(sub)) pushToken('@到下班');
    if ('中午'.startsWith(sub)) pushToken('@到中午');
    // 已经完整合法的 `@到...` 也保留自身以便按 Enter 确认落墨
    pushToken(typedWithAt);
    return out;
  }

  // 3) 模糊纯数字（如 `@15`、`@1`、`@25`）——按 Tab 原位循环：倒计时 ↔ 定点 ↔ 到某点倒计时！
  const bareDigits = q.match(/^(\d{1,3})$/);
  if (bareDigits) {
    const n = Number(bareDigits[1]);
    if (n > 0) {
      if (n <= 4) {
        // 小数字如 `@1` / `@2` 优先 `1h` / `15min` / `10min` / `1点`
        pushToken(`@${n}h`);
        pushToken(`@${n}min`);
        pushToken(`@${n}点`);
        pushToken(`@到${n}点`);
      } else if (n <= 23) {
        // 如 `@15`：优先 `@15min`（倒计时） → `@15点`（定点） → `@15:30`（定点） → `@到15点`（倒计时至15点） → `@15h`
        pushToken(`@${n}min`);
        pushToken(`@${n}点`);
        pushToken(`@${pad2(n)}:30`);
        pushToken(`@到${n}点`);
        pushToken(`@${n}h`);
      } else if (n <= 180) {
        pushToken(`@${n}min`);
        if (n === 25 || n === 45) {
          pushToken(`@番茄 ${n}min`);
        }
        pushToken(`@${n}s`);
      }
    }
    return out;
  }

  // 4) 数字 + 部分单位（如 `@15m` / `@15mi` / `@15分` / `@1.5`）
  const numUnit = q.match(/^(\d+(?:\.\d+)?)\s*([a-zA-Z\u4e00-\u9fa5]*)$/);
  if (numUnit) {
    const rawNum = numUnit[1]!;
    const unit = numUnit[2]!.toLowerCase();
    const n = Number(rawNum);
    if (unit === 'm' || unit === 'mi' || unit === 'min') {
      pushToken(`@${rawNum}min`);
    } else if (unit === '分' || unit === '分钟') {
      pushToken(`@${rawNum}分钟`);
      pushToken(`@${rawNum}min`);
    } else if (unit === 'h' || unit === 'hr' || unit === '小' || unit === '小时') {
      pushToken(`@${rawNum}h`);
      pushToken(`@${rawNum}小时`);
    } else if (unit === 's' || unit === 'se' || unit === 'sec' || unit === '秒') {
      pushToken(`@${rawNum}s`);
    } else if (unit === '点' && Number.isInteger(n) && n >= 0 && n <= 23) {
      pushToken(`@${n}点`);
      pushToken(`@${n}点半`);
      pushToken(`@${pad2(n)}:30`);
    } else if (unit === '' && rawNum.includes('.')) {
      pushToken(`@${rawNum}h`);
    }
  }

  // 5) 冒号时间补全（`@15:` → `@15:00` / `@15:30`；`@15:3` → `@15:30`）
  const colonPartial = q.match(/^(\d{1,2})[:：](\d?)$/);
  if (colonPartial) {
    const h = Number(colonPartial[1]);
    if (h >= 0 && h <= 23) {
      if (colonPartial[2] === '') {
        pushToken(`@${pad2(h)}:30`);
        pushToken(`@${pad2(h)}:00`);
      } else {
        pushToken(`@${pad2(h)}:${colonPartial[2]}0`);
        pushToken(`@${pad2(h)}:${colonPartial[2]}5`);
      }
    }
    return out;
  }

  // 6) 番茄快捷联想（`@番` / `@番茄` / `@pom`）
  if ('番茄'.startsWith(q) || 'pomodoro'.startsWith(qLower) || q.startsWith('番茄')) {
    if (q.startsWith('番茄')) {
      const rest = q.slice(2).trim();
      if (!rest) {
        pushToken('@番茄 25min');
        pushToken('@番茄 45min');
        pushToken('@番茄 15min');
      } else if (/^\d+$/.test(rest)) {
        pushToken(`@番茄 ${rest}min`);
      } else {
        pushToken(typedWithAt);
      }
    } else {
      pushToken('@番茄 25min');
      pushToken('@番茄 45min');
      pushToken('@番茄 15min');
    }
  }

  // 7) 常用中文时间词
  if ('明天'.startsWith(q) || q.startsWith('明天')) {
    const rest = q.startsWith('明天') ? q.slice(2).trim() : '';
    if (!rest) {
      pushToken('@明天 09:00');
      pushToken('@明天 10:00');
      pushToken('@明天 14:00');
      pushToken('@明天 20:00');
    } else if (/^\d{1,2}$/.test(rest)) {
      pushToken(`@明天 ${pad2(Number(rest))}:00`);
      pushToken(`@明天 ${pad2(Number(rest))}:30`);
    } else {
      pushToken(typedWithAt);
    }
  }
  if ('今晚'.startsWith(q) || q.startsWith('今晚')) {
    const rest = q.startsWith('今晚') ? q.slice(2).trim() : '';
    if (!rest) {
      pushToken('@今晚 20:00');
      pushToken('@今晚 21:00');
      pushToken('@今晚 22:00');
    } else if (/^\d{1,2}$/.test(rest)) {
      pushToken(`@今晚 ${rest}点`);
    } else {
      pushToken(typedWithAt);
    }
  }
  if ('下午'.startsWith(q)) {
    pushToken('@下午 14:00');
    pushToken('@下午 15:00');
  }
  if ('下班'.startsWith(q)) {
    pushToken('@下班');
    pushToken('@到下班');
  }
  if ('半小时'.startsWith(q)) {
    pushToken('@半小时');
  }

  // 8) 记忆应用 & 中英文缩写联想（`@wx` → `@微信`，`@vsc` → `@VS Code`）
  for (const app of matchAppsByQuery(q, knownApps, 4)) {
    pushToken(`@${app.displayName}`);
  }

  // 9) 如果当前输入本身已是合法完整词条但未进列表，补进首位方便回车落墨
  if (out.length === 0) {
    pushToken(typedWithAt);
  }

  return out;
}
