import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CardTodoEntry } from '../notes/noteTodoBatch';
import {
  computeChecklistDisplay,
  computeUnpackStepMs,
  extractRowEmoji,
  isTodoCentricNote,
  readCardPrefs,
  resolveDefaultCardContentMode,
  resolveDefaultCardDoneOrder,
  todoEntryKey,
  writeCardPrefs,
} from './todoChecklistModel';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('todoChecklistModel', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('detects todo-centric notes while leaving prose or media notes in full mode', () => {
    expect(isTodoCentricNote('- [ ] Tulips\n- [ ] Baguette\n- [x] Avocado')).toBe(true);
    expect(isTodoCentricNote('购物清单\n- [ ] 牛奶\n- [ ] 面包')).toBe(true);
    expect(isTodoCentricNote('普通随笔第一段\n第二段\n第三段\n- [ ] 顺手买水')).toBe(false);
    expect(isTodoCentricNote('![photo](clipflow-note://notes/2026/12/a.png)\n- [ ] 检查截图')).toBe(
      false,
    );
    expect(
      isTodoCentricNote('[🎙 0:04|dur=4.2](clipflow-audio://notes/audio/2026/12/a.wav)\n- [ ] 听录音'),
    ).toBe(false);
    expect(isTodoCentricNote('完全没有待办的纯文本')).toBe(false);
  });

  it('persists per-note card display preferences and honors explicit overrides', () => {
    const todoBody = '- [ ] Buy milk\n- [ ] Buy bread';
    expect(resolveDefaultCardContentMode(todoBody, readCardPrefs('n1'))).toBe('checklist');

    writeCardPrefs('n1', { contentMode: 'full' });
    expect(resolveDefaultCardContentMode(todoBody, readCardPrefs('n1'))).toBe('full');

    writeCardPrefs('n1', { doneOrder: 'bottom' });
    const stored = readCardPrefs('n1');
    expect(stored?.contentMode).toBe('full');
    expect(stored?.doneOrder).toBe('bottom');
  });

  it('extracts optional leading or trailing unicode emoji cleanly', () => {
    expect(extractRowEmoji('🌷 Tulips')).toEqual({ label: 'Tulips', emoji: '🌷' });
    expect(extractRowEmoji('买牛奶 🥛')).toEqual({ label: '买牛奶', emoji: '🥛' });
    expect(extractRowEmoji('回复产品评审邮件')).toEqual({ label: '回复产品评审邮件', emoji: null });
    expect(extractRowEmoji('123 测试')).toEqual({ label: '123 测试', emoji: null });
    expect(extractRowEmoji('🌷')).toEqual({ label: '🌷', emoji: null });
  });

  it('keeps confirming checked items visible during grace beat, then collapses them cleanly', () => {
    const todos: CardTodoEntry[] = [
      { origLineIndex: 0, text: 'Tulips', done: false },
      { origLineIndex: 1, text: 'Milk', done: true },
      { origLineIndex: 2, text: 'Avocado', done: true },
    ];

    const confirming = new Set([todoEntryKey(todos[1]!)]);
    const midCheck = computeChecklistDisplay(todos, confirming, 'collapse', false);
    expect(midCheck.visible.map((t) => t.text)).toEqual(['Tulips', 'Milk']);
    expect(midCheck.hiddenDoneCount).toBe(1);

    const settled = computeChecklistDisplay(todos, new Set(), 'collapse', false);
    expect(settled.visible.map((t) => t.text)).toEqual(['Tulips']);
    expect(settled.hiddenDoneCount).toBe(2);

    const peeked = computeChecklistDisplay(todos, new Set(), 'collapse', true);
    expect(peeked.visible.map((t) => t.text)).toEqual(['Tulips', 'Milk', 'Avocado']);
    expect(peeked.hiddenDoneCount).toBe(0);

    const keepOrder = computeChecklistDisplay(todos, new Set(), 'keep', false);
    expect(keepOrder.visible.map((t) => t.text)).toEqual(['Tulips', 'Milk', 'Avocado']);
    expect(keepOrder.autoCollapseDone).toBe(false);

    const bottomOrder = computeChecklistDisplay(todos, new Set(), 'bottom', false);
    expect(bottomOrder.visible.map((t) => t.text)).toEqual(['Tulips', 'Milk', 'Avocado']);
    expect(bottomOrder.autoCollapseDone).toBe(false);

    expect(resolveDefaultCardDoneOrder('checklist', null)).toBe('collapse');
    expect(resolveDefaultCardDoneOrder('full', null)).toBe('keep');
  });

  it('bounds unpack cascade step interval for short and long checklists', () => {
    expect(computeUnpackStepMs(1)).toBe(0);
    expect(computeUnpackStepMs(5)).toBe(68);
    expect(computeUnpackStepMs(20)).toBe(32);
  });
});
