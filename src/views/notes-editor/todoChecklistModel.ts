import { NOTE_AUDIO_SCHEME, splitNoteBodyAndAudio } from '../notes/noteAudio';
import { NOTE_IMAGE_SCHEME, splitNoteBodyAndImages } from '../notes/noteImages';
import { parseInlineTodoSegments } from '../notes/noteMarkdown';
import type { CardContentMode, CardDoneOrder, CardTodoEntry } from '../notes/noteTodoBatch';

const BLOCK_TODO_RE = /^\s*[-*+]\s+\[[ xX]\]/;

const PREFS_STORAGE_KEY = 'clipflow:note-card-prefs:v1';
const MAX_STORED_PREFS = 200;

const VALID_CONTENT_MODES = new Set<CardContentMode>(['checklist', 'full', 'todos', 'next']);
const VALID_DONE_ORDERS = new Set<CardDoneOrder>(['keep', 'collapse', 'bottom']);

export interface StoredCardPrefs {
  contentMode?: CardContentMode;
  doneOrder?: CardDoneOrder;
  updatedAt: number;
}

// 内存态偏好缓存：按 Storage 实例绑定（兼容测试 stub 替换与跨窗口 storage 事件自动失效），
// 避免高频读写反复触发同步 localStorage.getItem + JSON.parse
let prefsCache: { storage: Storage; map: Record<string, StoredCardPrefs> } | null = null;

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (event) => {
    if (!event.key || event.key === PREFS_STORAGE_KEY) {
      prefsCache = null;
    }
  });
}

export function todoEntryKey(entry: Pick<CardTodoEntry, 'origLineIndex' | 'inlineIndex'>): string {
  return `${entry.origLineIndex}:${entry.inlineIndex ?? 'row'}`;
}

/**
 * 判断便签是否以待办清单为主（至少包含 1 条待办，且非空正文行里至少一半为待办行、无图片/语音混排）。
 * 满足条件时，贴为桌面纸卡默认启用浮动清单卡片 UI（用户手动切换后以持久化偏好为准）。
 */
export function isTodoCentricNote(body: string): boolean {
  if (!body || !body.includes('[')) return false;

  if (body.includes(NOTE_AUDIO_SCHEME) && splitNoteBodyAndAudio(body).audios.length > 0) {
    return false;
  }
  if (body.includes(NOTE_IMAGE_SCHEME) && splitNoteBodyAndImages(body).images.length > 0) {
    return false;
  }

  let textLineCount = 0;
  let todoLineCount = 0;

  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    textLineCount += 1;
    if (
      BLOCK_TODO_RE.test(line) ||
      (line.includes('[') && parseInlineTodoSegments(line).some((seg) => seg.kind === 'todo'))
    ) {
      todoLineCount += 1;
    }
  }

  return todoLineCount > 0 && todoLineCount * 2 >= textLineCount;
}

export function resolveDefaultCardContentMode(body: string, stored?: StoredCardPrefs | null): CardContentMode {
  if (stored?.contentMode && VALID_CONTENT_MODES.has(stored.contentMode)) {
    return stored.contentMode;
  }
  return isTodoCentricNote(body) ? 'checklist' : 'full';
}

export function resolveDefaultCardDoneOrder(
  contentMode: CardContentMode,
  stored?: StoredCardPrefs | null,
): CardDoneOrder {
  if (stored?.doneOrder && VALID_DONE_ORDERS.has(stored.doneOrder)) {
    return stored.doneOrder;
  }
  return contentMode === 'checklist' ? 'collapse' : 'keep';
}

function getStorageSafe(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function readAllPrefs(): Record<string, StoredCardPrefs> {
  const storage = getStorageSafe();
  if (!storage) return {};
  if (prefsCache && prefsCache.storage === storage) {
    return prefsCache.map;
  }
  try {
    const raw = storage.getItem(PREFS_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    const map =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, StoredCardPrefs>)
        : {};
    prefsCache = { storage, map };
    return map;
  } catch {
    prefsCache = { storage, map: {} };
    return prefsCache.map;
  }
}

export function readCardPrefs(noteId: string): StoredCardPrefs | null {
  if (!noteId) return null;
  const map = readAllPrefs();
  const entry = map[noteId];
  if (!entry || typeof entry !== 'object') return null;
  const contentMode =
    entry.contentMode && VALID_CONTENT_MODES.has(entry.contentMode) ? entry.contentMode : undefined;
  const doneOrder =
    entry.doneOrder && VALID_DONE_ORDERS.has(entry.doneOrder) ? entry.doneOrder : undefined;
  if (!contentMode && !doneOrder) return null;
  return {
    contentMode,
    doneOrder,
    updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : 0,
  };
}

export function writeCardPrefs(
  noteId: string,
  patch: Partial<Pick<StoredCardPrefs, 'contentMode' | 'doneOrder'>>,
): void {
  if (!noteId) return;
  const storage = getStorageSafe();
  if (!storage) return;
  try {
    const map = readAllPrefs();
    const prev = map[noteId];
    map[noteId] = {
      contentMode: patch.contentMode ?? prev?.contentMode,
      doneOrder: patch.doneOrder ?? prev?.doneOrder,
      updatedAt: Date.now(),
    };
    const entries = Object.entries(map);
    if (entries.length > MAX_STORED_PREFS) {
      entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
      const trimmed = Object.fromEntries(entries.slice(0, MAX_STORED_PREFS));
      prefsCache = { storage, map: trimmed };
      storage.setItem(PREFS_STORAGE_KEY, JSON.stringify(trimmed));
      return;
    }
    prefsCache = { storage, map };
    storage.setItem(PREFS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota / private mode failures
  }
}

// 匹配单枚前置或后置 Unicode 绘文字（支持 ZWJ 组合、肤色修饰、旗帜与变体选择符，不误伤普通数字/符号）
const EMOJI_TOKEN =
  '(?:[\\u{1F1E6}-\\u{1F1FF}]{2}|\\p{Extended_Pictographic}(?:\\uFE0F|\\p{Emoji_Modifier})?(?:\\u200D\\p{Extended_Pictographic}(?:\\uFE0F|\\p{Emoji_Modifier})?)*)';
const LEADING_EMOJI_RE = new RegExp(`^(${EMOJI_TOKEN})\\s+(.+)$`, 'u');
const TRAILING_EMOJI_RE = new RegExp(`^(.+?)\\s+(${EMOJI_TOKEN})$`, 'u');

export interface SplitRowEmojiResult {
  label: string;
  emoji: string | null;
}

/**
 * 若待办行首或行尾带有独立绘文字（如「🌷 郁金香」或「买牛奶 🥛」），提取到右侧装饰位，
 * 保留纯文本用于左侧展示与划线；若无绘文字或仅含绘文字则保持原样。
 */
export function extractRowEmoji(text: string): SplitRowEmojiResult {
  const trimmed = text.trim();
  if (!trimmed) return { label: '', emoji: null };

  // 快速路径：首尾均为 ASCII（< 0x80）时不可能含前置/后置 Unicode 绘文字；无空白符时无需跑正则
  const firstCode = trimmed.charCodeAt(0);
  const lastCode = trimmed.charCodeAt(trimmed.length - 1);
  if (firstCode < 0x80 && lastCode < 0x80) return { label: trimmed, emoji: null };
  if (trimmed.indexOf(' ') === -1 && trimmed.indexOf('\t') === -1) {
    return { label: trimmed, emoji: null };
  }

  if (firstCode >= 0x80) {
    const lead = trimmed.match(LEADING_EMOJI_RE);
    if (lead && lead[2]?.trim()) {
      return { label: lead[2].trim(), emoji: lead[1]! };
    }
  }

  if (lastCode >= 0x80) {
    const trail = trimmed.match(TRAILING_EMOJI_RE);
    if (trail && trail[1]?.trim()) {
      return { label: trail[1].trim(), emoji: trail[2]! };
    }
  }

  return { label: trimmed, emoji: null };
}

export interface ChecklistDisplayState {
  visible: CardTodoEntry[];
  hiddenDoneCount: number;
  autoCollapseDone: boolean;
}

/**
 * 计算清单卡片当前应展示的行：
 * - `doneOrder === 'collapse'`（清单卡片默认）：已勾选项目在短暂停留确认后收起，
 *   但正在播放勾选确认动画（位于 `confirmingKeys`）的条目仍保持可见直至定时器结束；
 * - 若用户显式点开 `peekDone`、或将已完成项切换为 `'keep'` / `'bottom'`，则保留已完成项可见。
 */
export function computeChecklistDisplay(
  todos: CardTodoEntry[],
  confirmingKeys: ReadonlySet<string>,
  doneOrder: CardDoneOrder,
  peekDone: boolean,
): ChecklistDisplayState {
  const autoCollapseDone = doneOrder === 'collapse' && !peekDone;

  if (!autoCollapseDone) {
    if (doneOrder === 'bottom' || (doneOrder === 'collapse' && peekDone)) {
      const active = todos.filter((item) => !item.done);
      const done = todos.filter((item) => item.done);
      return { visible: [...active, ...done], hiddenDoneCount: 0, autoCollapseDone: false };
    }
    return { visible: todos, hiddenDoneCount: 0, autoCollapseDone: false };
  }

  const visible: CardTodoEntry[] = [];
  let hiddenDoneCount = 0;
  for (const item of todos) {
    if (!item.done || confirmingKeys.has(todoEntryKey(item))) {
      visible.push(item);
    } else {
      hiddenDoneCount += 1;
    }
  }
  return { visible, hiddenDoneCount, autoCollapseDone: true };
}

/**
 * 计算「重置清单（Unpack）」时的级联展开步进间隔（ms）：
 * 参考视频中 5 项清单由上至下依次弹回并同步倒数进度环；项数较多时自动收紧总时长不超过 ~380ms，
 * 避免长清单拖慢操作手感。
 */
export function computeUnpackStepMs(totalCount: number): number {
  if (totalCount <= 1) return 0;
  return Math.max(32, Math.min(72, Math.round(340 / totalCount)));
}
