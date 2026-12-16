import { describe, expect, it } from 'vitest';
import {
  clearDoneTodos,
  completeAllTodos,
  extractCardTodos,
  orderCardTodos,
  resetAllTodos,
} from './noteTodoBatch';

const SAMPLE = [
  '![photo](clipflow-note://img1.png)',
  '今晚吃饺子',
  '- [ ] 买饺子皮',
  '- [x] 准备蘸料',
  '顺路 [ ] 买葱 [x] 买醋',
  '[voice](clipflow-audio://a1.wav)',
].join('\n');

describe('noteTodoBatch', () => {
  it('completes and resets all block and inline todos while preserving media and prose', () => {
    const allDone = completeAllTodos(SAMPLE);
    expect(allDone).toContain('![photo](clipflow-note://img1.png)');
    expect(allDone).toContain('[voice](clipflow-audio://a1.wav)');
    expect(allDone).toContain('今晚吃饺子');
    expect(allDone).toContain('- [x] 买饺子皮');
    expect(allDone).toContain('顺路 [x] 买葱 [x] 买醋');

    const allReset = resetAllTodos(allDone);
    expect(allReset).toContain('- [ ] 买饺子皮');
    expect(allReset).toContain('- [ ] 准备蘸料');
    expect(allReset).toContain('顺路 [ ] 买葱 [ ] 买醋');
    expect(allReset).toContain('![photo](clipflow-note://img1.png)');
  });

  it('clears completed block todos without removing media or active tasks', () => {
    const cleared = clearDoneTodos(SAMPLE);
    expect(cleared).not.toContain('准备蘸料');
    expect(cleared).toContain('- [ ] 买饺子皮');
    expect(cleared).toContain('![photo](clipflow-note://img1.png)');
    expect(cleared).toContain('[voice](clipflow-audio://a1.wav)');
  });

  it('extracts todos with original line indices and supports keep/bottom/collapse ordering', () => {
    const todos = extractCardTodos(SAMPLE);
    expect(todos.map((t) => [t.origLineIndex, t.inlineIndex, t.done])).toEqual([
      [2, undefined, false],
      [3, undefined, true],
      [4, 0, false],
      [4, 1, true],
    ]);

    const bottom = orderCardTodos(todos, 'bottom');
    expect(bottom.visible.map((t) => t.done)).toEqual([false, false, true, true]);

    const collapsed = orderCardTodos(todos, 'collapse', false);
    expect(collapsed.visible).toHaveLength(2);
    expect(collapsed.collapsedDoneCount).toBe(2);
  });
});
